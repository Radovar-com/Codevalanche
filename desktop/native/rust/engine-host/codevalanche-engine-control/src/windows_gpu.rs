//! Windows display adapters and live WDDM counters. All observations are
//! optional. Never attribute a different adapter or process to this load.
use super::{is_likely_integrated_gpu, GpuAdapter};
use std::ptr::{null, null_mut};
use windows_sys::Win32::System::{Performance::*, Registry::*};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

struct Key(HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        // SAFETY: Only a successfully opened subkey enters this unique
        // owner. No other code closes it or stores a borrowed handle.
        unsafe { RegCloseKey(self.0) };
    }
}

impl Key {
    fn open(path: &str) -> Option<Self> {
        let mut key = null_mut();
        // SAFETY: HKLM is predefined. The NUL-terminated UTF-16 path and
        // writable HKEY slot live through the call. Only success transfers ownership.
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                wide(path).as_ptr(),
                0,
                KEY_READ,
                &mut key,
            )
        };
        (status == 0).then(|| Self(key))
    }

    fn text(&self, name: &str) -> Option<String> {
        let mut buf = [0u16; 512];
        let mut len = size_of_val(&buf) as u32;
        // SAFETY: self owns the live key. The terminated name, exclusive
        // UTF-16 array and separate byte count live through RegGetValueW.
        // Null subkey selects this key and the type output is optional.
        let status = unsafe {
            RegGetValueW(
                self.0,
                null(),
                wide(name).as_ptr(),
                RRF_RT_REG_SZ,
                null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if status != 0 {
            return None;
        }
        let end = buf.iter().position(|&n| n == 0)?;
        let text = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        (!text.is_empty()).then_some(text)
    }

    fn number(&self, name: &str) -> Option<u64> {
        let mut buf = [0u8; 8];
        let mut len = buf.len() as u32;
        // SAFETY: The borrowed key and terminated name outlive the call.
        // len gives the byte buffer's full writable extent. Optional subkey
        // and type outputs are unused. Only successful 4/8-byte reads count.
        let status = unsafe {
            RegGetValueW(
                self.0,
                null(),
                wide(name).as_ptr(),
                RRF_RT_REG_QWORD | RRF_RT_REG_DWORD | RRF_RT_REG_BINARY,
                null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        };
        (status == 0 && matches!(len, 4 | 8)).then(|| u64::from_le_bytes(buf))
    }
}

pub(super) fn adapters() -> Vec<GpuAdapter> {
    (0..16).filter_map(|index| {
        let key = Key::open(&format!(
            r"SYSTEM\CurrentControlSet\Control\Class\{{4d36e968-e325-11ce-bfc1-08002be10318}}\{index:04}"
        ))?;
        let name = key.text("DriverDesc")?;
        let driver_version = key.text("DriverVersion");
        let vram_bytes = key.number("HardwareInformation.qwMemorySize")
            .or_else(|| key.number("HardwareInformation.MemorySize")).unwrap_or(0);
        let integrated = is_likely_integrated_gpu(&name, vram_bytes);
        Some(GpuAdapter { name, driver_version, vram_bytes, integrated })
    }).collect()
}

struct Query(PDH_HQUERY);

impl Drop for Query {
    fn drop(&mut self) {
        // SAFETY: Only an opened query reaches this sole owner. Closing it
        // releases its counters after their last use, including early exits.
        unsafe { PdhCloseQuery(self.0) };
    }
}

/// One synchronized sample of absolute byte counts. English counter names
/// work independently of the language of the Windows installation.
fn sample<const N: usize>(paths: [String; N]) -> Option<[u64; N]> {
    let mut raw = null_mut();
    // SAFETY: Null selects live data. raw is an exclusive output slot
    // and becomes an owned query only on success.
    if unsafe { PdhOpenQueryW(null(), 0, &mut raw) } != 0 {
        return None;
    }
    let query = Query(raw);
    let mut counters = [null_mut(); N];
    for (counter, path) in counters.iter_mut().zip(paths) {
        // SAFETY: The query is open. Each NUL-terminated path stays live
        // for the call and each counter gets its own writable handle slot.
        if unsafe { PdhAddEnglishCounterW(query.0, wide(&path).as_ptr(), 0, counter) } != 0 {
            return None;
        }
    }
    // SAFETY: query owns all registered counters and is used synchronously.
    if unsafe { PdhCollectQueryData(query.0) } != 0 {
        return None;
    }
    let mut bytes = [0; N];
    for (out, counter) in bytes.iter_mut().zip(counters) {
        let mut result = PDH_FMT_COUNTERVALUE::default();
        // SAFETY: This counter belongs to the still-open, sampled query.
        // The type output is optional and result is a separate writable value.
        if unsafe { PdhGetFormattedCounterValue(counter, PDH_FMT_LARGE, null_mut(), &mut result) }
            != 0
            || !matches!(
                result.CStatus,
                PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
            )
        {
            return None;
        }
        // SAFETY: The successful PDH_FMT_LARGE call and valid/new status
        // above establish that largeValue is the initialized union member.
        *out = u64::try_from(unsafe { result.Anonymous.largeValue }).ok()?;
    }
    Some(bytes)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Adapter(u64);

impl Adapter {
    /// Match the driver's description to a unique DirectX adapter identifier.
    /// Ambiguous duplicate cards keep their ordinary static placement.
    pub(crate) fn find(name: &str) -> Option<Self> {
        const ROOT: &str = r"SOFTWARE\Microsoft\DirectX";
        let root = Key::open(ROOT)?;
        let mut found = None;
        for index in 0..64 {
            let mut buf = [0u16; 256];
            let mut len = buf.len() as u32;
            // SAFETY: root stays open. len gives the number of writable
            // UTF-16 units including terminator space. Reserved and unused
            // outputs are null. Only a successful enumeration supplies a name.
            let status = unsafe {
                RegEnumKeyExW(
                    root.0,
                    index,
                    buf.as_mut_ptr(),
                    &mut len,
                    null(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                )
            };
            if status == windows_sys::Win32::Foundation::ERROR_NO_MORE_ITEMS {
                return found;
            }
            if status != 0 {
                return None;
            }
            let sub = String::from_utf16_lossy(&buf[..len as usize]);
            let Some(key) = Key::open(&format!(r"{ROOT}\{sub}")) else {
                continue;
            };
            if key
                .text("Description")
                .is_some_and(|s| s.eq_ignore_ascii_case(name))
            {
                let id = Self(key.number("AdapterLuid")?);
                if found.is_some_and(|previous| previous != id) {
                    return None;
                }
                found = Some(id);
            }
        }
        None
    }

    fn instance(self) -> String {
        format!("luid_0x{:08x}_0x{:08x}_phys_0", self.0 >> 32, self.0 as u32)
    }

    pub(crate) fn dedicated(self) -> Option<u64> {
        sample([format!(
            r"\GPU Adapter Memory({})\Dedicated Usage",
            self.instance()
        )])
        .map(|v| v[0])
    }

    pub(crate) fn process(self, pid: u32) -> Option<[u64; 2]> {
        sample(self.process_paths(pid)?)
    }

    fn process_paths(self, pid: u32) -> Option<[String; 2]> {
        if pid == 0 {
            return None;
        }
        let instance = format!("pid_{pid}_{}", self.instance());
        Some(
            ["Dedicated", "Shared"]
                .map(|counter| format!(r"\GPU Process Memory({instance})\{counter} Usage")),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_adapter_identity_and_missing_samples() {
        let adapter = Adapter(0x0000000100013552);
        assert_eq!(adapter.instance(), "luid_0x00000001_0x00013552_phys_0");
        assert_eq!(adapter.process(0), None);
        assert_eq!(Adapter::find("non-existent synthetic adapter"), None);
    }

    #[test]
    fn process_counter_identity_and_optional_live_sample() {
        // Every Windows runner checks the actual pair passed to PDH, in
        // order, even when there is no graphics driver or resident process.
        let adapter = Adapter(0xabcd0123_00000042);
        assert_eq!(adapter.process_paths(0), None);
        assert_eq!(adapter.process_paths(1234).unwrap(), [
            r"\GPU Process Memory(pid_1234_luid_0xabcd0123_0x00000042_phys_0)\Dedicated Usage",
            r"\GPU Process Memory(pid_1234_luid_0xabcd0123_0x00000042_phys_0)\Shared Usage",
        ]);
        if let Some(pid) = std::env::var_os("CV_FIXTURE_GPU_PID") {
            measure_live_gpu_counters(pid.to_str().unwrap().parse().unwrap());
        } else {
            eprintln!("Verified counter paths only. Live sampling needs CV_FIXTURE_GPU_PID.");
        }
    }

    fn measure_live_gpu_counters(pid: u32) {
        let hw = super::super::probe_system();
        let gpu = hw.primary_gpu().unwrap();
        let adapter = Adapter::find(&gpu.name).unwrap();
        let start = std::time::Instant::now();
        let dedicated = adapter.dedicated().unwrap();
        let elapsed = start.elapsed();
        let [used, shared] = adapter.process(pid).unwrap();
        println!(
            "adapter={} total={} dedicated={} query={elapsed:?} process={} shared={}",
            gpu.name, gpu.vram_bytes, dedicated, used, shared
        );
        assert!(dedicated > 0 && dedicated <= gpu.vram_bytes && used > 0);
        assert_eq!(adapter.process(u32::MAX), None);
    }
}
