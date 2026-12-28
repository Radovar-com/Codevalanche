use super::{check, scale::Scale, SilentExport, Failure, IO, UNSUPPORTED};
use std::{path::Path, sync::atomic::AtomicBool};
use windows::{
    core::{Interface, GUID, HSTRING, PCWSTR},
    Win32::{
        Media::MediaFoundation::*,
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED},
    },
};

const VIDEO: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
const READ: Failure = "mix_export_decode";
const WRITE: Failure = "mix_export_encode";
const TIMING: Failure = "mix_export_timing";

fn fail(code: Failure) -> impl FnOnce(windows::core::Error) -> Failure {
    move |_| code
}

// A hardware URL on the active encoder is positive evidence only. An absent
// attribute does not prove that the entire pipeline ran on the CPU.
fn reports_hardware(sink: &IMFSinkWriter, stream: u32) -> bool {
    // SAFETY: Query only interfaces owned by this writer on its MTA thread.
    unsafe {
        let Ok(writer) = sink.cast::<IMFSinkWriterEx>() else {
            return false;
        };
        for i in 0..8 {
            let mut category = GUID::default();
            let mut transform = None;
            if writer
                .GetTransformForStream(stream, i, Some(&mut category), &mut transform)
                .is_err()
            {
                break;
            }
            if category == MFT_CATEGORY_VIDEO_ENCODER {
                return transform
                    .and_then(|m| m.GetAttributes().ok())
                    .and_then(|a| a.GetStringLength(&MFT_ENUM_HARDWARE_URL_Attribute).ok())
                    .is_some_and(|len| len > 0);
            }
        }
        false
    }
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: an `Apartment` exists only after `CoInitializeEx` succeeded on
        // this thread, and it is dropped on the same thread.
        unsafe {
            CoUninitialize();
        }
    }
}
struct Foundation;
impl Drop for Foundation {
    fn drop(&mut self) {
        // SAFETY: a `Foundation` exists only after `MFStartup` succeeded, so this
        // is the one matching shutdown.
        unsafe {
            let _ = MFShutdown();
        }
    }
}

fn pack(w: u32, h: u32) -> u64 {
    ((w as u64) << 32) | h as u64
}
fn tick(frame: u32) -> i64 {
    (frame as i64 * 10_000_000 + 15) / 30
}

fn video_type(
    format: &GUID,
    output: Option<&SilentExport>,
) -> windows::core::Result<IMFMediaType> {
    // SAFETY: New COM media type with no cross-thread access.
    unsafe {
        let ty = MFCreateMediaType()?;
        ty.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        ty.SetGUID(&MF_MT_SUBTYPE, format)?;
        if let Some(req) = output {
            ty.SetUINT64(&MF_MT_FRAME_SIZE, pack(req.width, req.height))?;
            ty.SetUINT64(&MF_MT_FRAME_RATE, pack(30, 1))?;
            ty.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
            ty.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            if *format == MFVideoFormat_H264 {
                ty.SetUINT32(&MF_MT_AVG_BITRATE, req.bitrate)?;
                ty.SetUINT32(&MF_MT_MAX_KEYFRAME_SPACING, 60)?;
                ty.SetUINT32(&MF_MT_MPEG2_PROFILE, 66)?; // AVC Baseline
            }
        }
        Ok(ty)
    }
}

fn reader(path: &Path) -> Result<(IMFSourceReader, usize, usize), Failure> {
    // SAFETY: A local MP4 byte stream is pinned by the host for the entire job.
    unsafe {
        let stream = MFCreateFile(
            MF_ACCESSMODE_READ,
            MF_OPENMODE_FAIL_IF_NOT_EXIST,
            MF_FILEFLAGS_NONE,
            &HSTRING::from(path.as_os_str()),
        )
        .map_err(fail(IO))?;
        let reader =
            MFCreateSourceReaderFromByteStream(&stream, None).map_err(fail("mix_export_reader"))?;
        // Require exactly one track and require it to be AVC video.
        match reader.GetNativeMediaType(1, 0) {
            Err(e) if e.code() == MF_E_INVALIDSTREAMNUMBER => {}
            _ => return Err(UNSUPPORTED),
        }
        let source = reader.GetNativeMediaType(0, 0).map_err(fail(UNSUPPORTED))?;
        if source.GetGUID(&MF_MT_MAJOR_TYPE).ok() != Some(MFMediaType_Video)
            || source.GetGUID(&MF_MT_SUBTYPE).ok() != Some(MFVideoFormat_H264)
            || source.GetUINT32(&MF_MT_VIDEO_ROTATION).unwrap_or(0) != 0
            || source
                .GetUINT64(&MF_MT_PIXEL_ASPECT_RATIO)
                .unwrap_or(pack(1, 1))
                != pack(1, 1)
        {
            return Err(UNSUPPORTED);
        }
        let size = source
            .GetUINT64(&MF_MT_FRAME_SIZE)
            .map_err(fail(UNSUPPORTED))?;
        let (w, h) = ((size >> 32) as usize, size as u32 as usize);
        if w < 16 || h < 16 || w > 4096 || h > 4096 || w * h > 4096 * 2160 || (w | h) & 1 != 0 {
            return Err(UNSUPPORTED);
        }
        let raw = video_type(&MFVideoFormat_NV12, None).map_err(fail(READ))?;
        reader
            .SetCurrentMediaType(VIDEO, None, &raw)
            .map_err(fail("mix_export_nv12"))?;
        Ok((reader, w, h))
    }
}

fn writer(path: &Path, req: &SilentExport) -> Result<(IMFSinkWriter, u32), Failure> {
    // SAFETY: An exclusive byte stream prevents replacing an existing file.
    // Default writer throttling provides backpressure. Enable hardware MFTs
    // where available, without requiring a GPU on software-only machines.
    unsafe {
        let stream = MFCreateFile(
            MF_ACCESSMODE_READWRITE,
            MF_OPENMODE_FAIL_IF_EXIST,
            MF_FILEFLAGS_NONE,
            &HSTRING::from(path.as_os_str()),
        )
        .map_err(fail(IO))?;
        let mut attrs = None;
        MFCreateAttributes(&mut attrs, 3).map_err(fail(WRITE))?;
        let attrs = attrs.ok_or(WRITE)?;
        attrs
            .SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4)
            .map_err(fail(WRITE))?;
        attrs
            .SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)
            .map_err(fail(WRITE))?;
        attrs.SetUINT32(&MF_LOW_LATENCY, 1).map_err(fail(WRITE))?;
        let sink = MFCreateSinkWriterFromURL(PCWSTR::null(), &stream, &attrs)
            .map_err(fail("mix_export_writer"))?;
        let encoded = video_type(&MFVideoFormat_H264, Some(req)).map_err(fail(WRITE))?;
        let index = sink
            .AddStream(&encoded)
            .map_err(fail("mix_export_stream"))?;
        let raw = video_type(&MFVideoFormat_NV12, Some(req)).map_err(fail(WRITE))?;
        let mut settings = None;
        MFCreateAttributes(&mut settings, 1).map_err(fail(WRITE))?;
        let settings = settings.ok_or(WRITE)?;
        settings
            .SetUINT32(&CODECAPI_AVEncMPVGOPSize, 60)
            .map_err(fail(WRITE))?;
        sink.SetInputMediaType(index, &raw, &settings)
            .map_err(fail("mix_export_h264"))?;
        sink.BeginWriting().map_err(fail("mix_export_begin"))?;
        Ok((sink, index))
    }
}

fn pixels(sample: &IMFSample, dst: &mut [u8]) -> Result<(), Failure> {
    // SAFETY: Convert decoder padding/stride to tightly packed NV12 before scaling.
    unsafe {
        let buf = sample.ConvertToContiguousBuffer().map_err(fail(READ))?;
        if let Ok(plane) = buf.cast::<IMF2DBuffer>() {
            if plane.GetContiguousLength().map_err(fail(READ))? as usize != dst.len() {
                return Err("mix_export_stride");
            }
            plane.ContiguousCopyTo(dst).map_err(fail(READ))?;
        } else {
            let mut p = std::ptr::null_mut();
            let mut len = 0;
            buf.Lock(&mut p, None, Some(&mut len)).map_err(fail(READ))?;
            let valid = !p.is_null() && len as usize == dst.len();
            if valid {
                std::ptr::copy_nonoverlapping(p, dst.as_mut_ptr(), dst.len());
            }
            buf.Unlock().map_err(fail(READ))?;
            if !valid {
                return Err("mix_export_stride");
            }
        }
        Ok(())
    }
}

fn submit(
    sink: &IMFSinkWriter,
    index: u32,
    pixels: &[u8],
    start: i64,
    end: i64,
) -> Result<(), Failure> {
    // SAFETY: The fresh MF allocation is locked for the bounded copy only.
    unsafe {
        let len = pixels.len() as u32;
        let buf = MFCreateMemoryBuffer(len).map_err(fail(WRITE))?;
        let mut p = std::ptr::null_mut();
        let mut cap = 0;
        buf.Lock(&mut p, Some(&mut cap), None)
            .map_err(fail(WRITE))?;
        let valid = !p.is_null() && cap >= len;
        if valid {
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), p, pixels.len());
        }
        buf.Unlock().map_err(fail(WRITE))?;
        if !valid {
            return Err(WRITE);
        }
        buf.SetCurrentLength(len).map_err(fail(WRITE))?;
        let sample = MFCreateSample().map_err(fail(WRITE))?;
        sample.AddBuffer(&buf).map_err(fail(WRITE))?;
        sample.SetSampleTime(start).map_err(fail(WRITE))?;
        sample.SetSampleDuration(end - start).map_err(fail(WRITE))?;
        sink.WriteSample(index, &sample).map_err(fail(WRITE))
    }
}

pub(super) fn run(
    input: &Path,
    output: &Path,
    req: &SilentExport,
    cancelled: &AtomicBool,
    progress: &mut impl FnMut(u32),
) -> Result<(u32, u32, bool), Failure> {
    // SAFETY: Each successful initialization has a matching drop on this thread.
    // COM objects are created after the guards so they drop before MFShutdown.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(fail("mix_export_com"))?;
        let _com = Apartment;
        MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).map_err(fail("mix_export_startup"))?;
        let _mf = Foundation;
        let (reader, w, h) = reader(input)?;
        let (sink, index) = writer(output, req)?;
        let mut src = vec![0u8; w * h * 3 / 2];
        let mut padded = Vec::new();
        let mut layout = (w, h);
        let mut dst = vec![0u8; (req.width * req.height * 3 / 2) as usize];
        let scale = Scale::new(w, h, req);
        let end = i64::from(req.duration_ms) * 10000;
        let mut seen = 0;
        let mut written = 0;
        let mut prev: i64 = -1;
        let mut duration = 0;
        let mut percent = 0;
        let mut calls = 0;
        loop {
            check(cancelled)?;
            calls += 1;
            if calls > 40_000 {
                return Err(UNSUPPORTED);
            }
            let (mut flags, mut time, mut sample) = (0, 0, None);
            reader
                .ReadSample(
                    VIDEO,
                    0,
                    None,
                    Some(&mut flags),
                    Some(&mut time),
                    Some(&mut sample),
                )
                .map_err(fail(READ))?;
            if flags
                & (MF_SOURCE_READERF_ERROR.0
                    | MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED.0
                    | MF_SOURCE_READERF_NEWSTREAM.0) as u32
                != 0
            {
                return Err(READ);
            }
            if seen == 0 || flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                let current = reader.GetCurrentMediaType(VIDEO).map_err(fail(READ))?;
                let size = current.GetUINT64(&MF_MT_FRAME_SIZE).map_err(fail(READ))?;
                let (cw, ch) = ((size >> 32) as usize, size as u32 as usize);
                if current.GetGUID(&MF_MT_SUBTYPE).ok() != Some(MFVideoFormat_NV12)
                    || !(w..=w.next_multiple_of(16)).contains(&cw)
                    || !(h..=h.next_multiple_of(16)).contains(&ch)
                    || (cw | ch) & 1 != 0
                    || (seen > 0 && layout != (cw, ch))
                {
                    return Err("mix_export_resolution");
                }
                layout = (cw, ch);
                if layout != (w, h) {
                    padded.resize(cw * ch * 3 / 2, 0);
                }
            }
            let eos = flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0;
            if sample.is_none() && !eos {
                continue;
            }
            if eos {
                if sample.is_some()
                    || seen == 0
                    || duration <= 0
                    || (prev.saturating_add(duration) - end).abs() > 10000
                {
                    return Err(TIMING);
                }
                time = end;
            } else if time <= prev || time >= end || (seen == 0 && time != 0) {
                return Err(TIMING);
            }
            // One-sample lookahead. Hold the last image across VFR pauses. A
            // sample exactly on a frame boundary belongs to the new frame.
            while tick(written) < time {
                check(cancelled)?;
                submit(
                    &sink,
                    index,
                    &dst,
                    tick(written),
                    tick(written + 1).min(end),
                )?;
                written += 1;
                let next = (tick(written) * 100 / end).min(99) as u32;
                if next > percent {
                    percent = next;
                    progress(percent);
                }
            }
            if eos {
                break;
            }
            let sample = sample.ok_or(READ)?;
            prev = time;
            duration = sample.GetSampleDuration().map_err(fail(TIMING))?;
            if layout == (w, h) {
                pixels(&sample, &mut src)?;
            } else {
                // AVC decoders expose whole macroblocks, with padding at right/bottom.
                pixels(&sample, &mut padded)?;
                let (cw, ch) = layout;
                let (py, puv) = padded.split_at(cw * ch);
                let (y, uv) = src.split_at_mut(w * h);
                for (plane, packed) in [(py, y), (puv, uv)] {
                    for (row, to) in plane.chunks_exact(cw).zip(packed.chunks_exact_mut(w)) {
                        to.copy_from_slice(&row[..w]);
                    }
                }
            }
            scale.draw(&src, &mut dst);
            seen += 1;
        }
        check(cancelled)?;
        let hardware_reported = reports_hardware(&sink, index);
        sink.Finalize().map_err(fail("mix_export_finalize"))?;
        Ok((written, seen, hardware_reported))
    }
}
