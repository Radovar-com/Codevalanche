use std::time::Instant;
use serde_json::{json, Value};
use windows_sys::Win32::{
    Foundation::FILETIME,
    System::Threading::{GetCurrentProcess, GetProcessIoCounters, GetProcessTimes, IO_COUNTERS},
};

pub(crate) struct Cost {
    wall: Instant,
    cpu: u64,
    read: u64,
    written: u64,
}
impl Cost {
    pub(crate) fn get() -> Result<Self, &'static str> {
        let mut times = [FILETIME::default(); 4];
        let mut io = IO_COUNTERS::default();
        let [creation, exit, kernel, user] = &mut times;
        let process = unsafe { GetCurrentProcess() };
        if unsafe { GetProcessTimes(process, creation, exit, kernel, user) } == 0
            || unsafe { GetProcessIoCounters(process, &mut io) } == 0
        {
            return Err("counters");
        }
        let ticks = |v: &FILETIME| ((v.dwHighDateTime as u64) << 32) | v.dwLowDateTime as u64;
        Ok(Self {
            wall: Instant::now(),
            cpu: ticks(kernel) + ticks(user),
            read: io.ReadTransferCount,
            written: io.WriteTransferCount,
        })
    }
    pub(crate) fn since(&self, older: &Self) -> Value {
        json!({"wall_ms":self.wall.duration_since(older.wall).as_millis() as u64,"cpu_ms":(self.cpu-older.cpu)/10000,
         "read_bytes":self.read-older.read,"write_bytes":self.written-older.written})
    }
}
