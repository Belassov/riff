//! WASAPI output (Windows), event driven, on a dedicated MMCSS "Pro Audio" thread.
//!
//! Shared mode: the device mix format (normally float32 at 44.1/48 kHz); the decoder thread
//! resamples to it. Exclusive mode: integer PCM at the source rate when the device accepts it
//! (format preference 32-bit container/24 valid → 32/32 → 24 packed → 16), otherwise the nearest
//! supported rate (+ resampling, reported as not bit-perfect). Period 20 ms, aligned to the device
//! (`AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED` handled).
//!
//! The thread: COM init (MTA) → negotiate → report `OpenedFormat` → receive `Renderer` → prefill →
//! `Start` → loop { wait event; GetBuffer; renderer.render; convert; ReleaseBuffer }.
//! Device loss (`AUDCLNT_E_DEVICE_INVALIDATED`) or a stalled device ends the loop and is reported
//! on the `faults` channel; the controller pauses, surfaces the error and retries (see README).
//!
//! `DeviceWatcher` registers an `IMMNotificationClient` so the controller can follow default-device
//! changes in shared mode.

use super::{DeviceEvent, OpenRequest, OpenedFormat, OutputError, OutputStream, PROBE_RATES};
use crate::dsp::{Converter, SampleFormat};
use crate::render::Renderer;
use anyhow::{anyhow, bail, Context};
use crossbeam_channel::{bounded, Sender};
use riff_core::{OutputDevice, OutputMode, PlayerErrorKind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use windows::core::{GUID, HRESULT, PCWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{CloseHandle, HANDLE, PROPERTYKEY, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::System::Threading::{
    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW, WaitForSingleObject,
};

const SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
const SUBTYPE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
const WAVE_FORMAT_PCM_TAG: u16 = 1;
const WAVE_FORMAT_FLOAT_TAG: u16 = 3;
const WAVE_FORMAT_EXT_TAG: u16 = 0xFFFE;
const E_NOT_ALIGNED: HRESULT = HRESULT(0x88890019_u32 as i32);
const E_IN_USE: HRESULT = HRESULT(0x8889000A_u32 as i32);
const E_EXCL_NOT_ALLOWED: HRESULT = HRESULT(0x8889000E_u32 as i32);
const PERIOD_EXCLUSIVE_HNS: i64 = 200_000; // 20 ms
const BUFFER_SHARED_HNS: i64 = 300_000; // 30 ms

/// Exclusive format candidates: (container bits, valid bits).
const EXCL_FORMATS: [(u16, u16); 4] = [(32, 24), (32, 32), (24, 24), (16, 16)];

struct Com(bool);

fn com() -> Com {
    // S_FALSE (already initialized) is fine; RPC_E_CHANGED_MODE (STA thread) still lets us use COM.
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    Com(hr.is_ok())
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

fn enumerator() -> anyhow::Result<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.context("MMDeviceEnumerator")
}

fn device_id(dev: &IMMDevice) -> anyhow::Result<String> {
    unsafe {
        let p = dev.GetId()?;
        let s = p.to_string().unwrap_or_default();
        CoTaskMemFree(Some(p.0 as *const _));
        Ok(s)
    }
}

fn device_name(dev: &IMMDevice) -> String {
    unsafe {
        let Ok(store) = dev.OpenPropertyStore(STGM_READ) else { return "Unknown device".into() };
        let key: PROPERTYKEY = PKEY_Device_FriendlyName;
        let Ok(pv) = store.GetValue(&key) else { return "Unknown device".into() };
        match PropVariantToStringAlloc(&pv) {
            Ok(p) => {
                let s = p.to_string().unwrap_or_default();
                CoTaskMemFree(Some(p.0 as *const _));
                s
            }
            Err(_) => "Unknown device".into(),
        }
    }
}

fn get_device(en: &IMMDeviceEnumerator, id: Option<&str>) -> anyhow::Result<IMMDevice> {
    unsafe {
        match id {
            None => en.GetDefaultAudioEndpoint(eRender, eConsole).context("no default output device"),
            Some(id) => {
                let w: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
                en.GetDevice(PCWSTR(w.as_ptr())).with_context(|| format!("output device not found: {id}"))
            }
        }
    }
}

fn default_device_id(en: &IMMDeviceEnumerator) -> Option<String> {
    let d = unsafe { en.GetDefaultAudioEndpoint(eRender, eConsole) }.ok()?;
    device_id(&d).ok()
}

fn channel_mask(ch: usize) -> u32 {
    match ch {
        1 => 0x4,
        2 => 0x3,
        4 => 0x33,
        6 => 0x3F,
        8 => 0x63F,
        n => ((1u64 << n.min(31)) - 1) as u32,
    }
}

fn ext_format(rate: u32, ch: usize, container: u16, valid: u16, float: bool) -> WAVEFORMATEXTENSIBLE {
    let block = ch as u16 * container / 8;
    WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_EXT_TAG,
            nChannels: ch as u16,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: rate * block as u32,
            nBlockAlign: block,
            wBitsPerSample: container,
            cbSize: 22,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 { wValidBitsPerSample: valid },
        dwChannelMask: channel_mask(ch),
        SubFormat: if float { SUBTYPE_FLOAT } else { SUBTYPE_PCM },
    }
}

fn sample_format(container: u16, valid: u16, float: bool) -> Option<SampleFormat> {
    Some(match (float, container) {
        (true, 32) => SampleFormat::F32,
        (false, 16) => SampleFormat::I16,
        (false, 24) => SampleFormat::I24,
        (false, 32) => SampleFormat::I32 { valid },
        _ => return None,
    })
}

/// Decode a WAVEFORMATEX(TENSIBLE) pointer → (rate, channels, sample format).
unsafe fn parse_format(p: *const WAVEFORMATEX) -> anyhow::Result<(u32, usize, SampleFormat)> {
    let f = unsafe { std::ptr::read_unaligned(p) };
    let (tag, ch, rate, bits) = (f.wFormatTag, f.nChannels, f.nSamplesPerSec, f.wBitsPerSample);
    let (float, valid) = if tag == WAVE_FORMAT_EXT_TAG {
        let e = unsafe { std::ptr::read_unaligned(p as *const WAVEFORMATEXTENSIBLE) };
        let sub = e.SubFormat;
        let valid = unsafe { e.Samples.wValidBitsPerSample };
        (sub == SUBTYPE_FLOAT, if valid == 0 { bits } else { valid })
    } else {
        (tag == WAVE_FORMAT_FLOAT_TAG, bits)
    };
    if !float && tag != WAVE_FORMAT_PCM_TAG && tag != WAVE_FORMAT_EXT_TAG {
        bail!("unsupported mix format tag {tag}");
    }
    let sf = sample_format(bits, valid, float).ok_or_else(|| anyhow!("unsupported mix format {bits} bit"))?;
    Ok((rate, ch as usize, sf))
}

fn exclusive_format(client: &IAudioClient, rate: u32, ch: usize) -> Option<(WAVEFORMATEXTENSIBLE, SampleFormat)> {
    for (container, valid) in EXCL_FORMATS {
        let f = ext_format(rate, ch, container, valid, false);
        let hr = unsafe {
            client.IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, &f as *const _ as *const WAVEFORMATEX, None)
        };
        if hr.is_ok() && hr.0 == 0 {
            return Some((f, sample_format(container, valid, false)?));
        }
    }
    None
}

fn probe_rates(client: &IAudioClient, ch: usize) -> Vec<u32> {
    PROBE_RATES.iter().copied().filter(|&r| exclusive_format(client, r, ch).is_some()).collect()
}

/// Enumerate active render endpoints.
pub fn list_devices() -> anyhow::Result<Vec<OutputDevice>> {
    let _com = com();
    let en = enumerator()?;
    let def = default_device_id(&en);
    let coll = unsafe { en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)? };
    let n = unsafe { coll.GetCount()? };
    let mut out = Vec::new();
    for i in 0..n {
        let Ok(dev) = (unsafe { coll.Item(i) }) else { continue };
        let Ok(id) = device_id(&dev) else { continue };
        let name = device_name(&dev);
        let rates = match unsafe { dev.Activate::<IAudioClient>(CLSCTX_ALL, None) } {
            Ok(c) => probe_rates(&c, 2),
            Err(_) => Vec::new(),
        };
        out.push(OutputDevice { is_default: def.as_deref() == Some(id.as_str()), id, name, exclusive_rates: rates });
    }
    Ok(out)
}

struct Setup {
    client: IAudioClient,
    render: IAudioRenderClient,
    event: HANDLE,
    buffer_frames: u32,
    /// Frames between two device wake-ups (exclusive: the buffer; shared: the engine period).
    period_frames: u32,
    /// Stream latency reported by the device, in frames (0 when unknown).
    latency_frames: u32,
    fmt: OpenedFormat,
}

fn hns_to_frames(hns: i64, rate: u32) -> u32 {
    (hns.max(0) as f64 * rate as f64 / 10_000_000.0).round() as u32
}

/// A WASAPI error as a classified `OutputError` (kind + English detail for the log).
fn dev_err(e: windows::core::Error) -> anyhow::Error {
    use PlayerErrorKind as K;
    let (kind, hint, detail): (K, Option<String>, String) = match e.code() {
        AUDCLNT_E_DEVICE_INVALIDATED => (K::DeviceLost, None, "output device disconnected".into()),
        E_IN_USE => (K::DeviceBusy, None, "output device is busy (used exclusively by another application)".into()),
        E_EXCL_NOT_ALLOWED => (
            K::DeviceFormat,
            Some(riff_core::i18n::tr("output.exclusiveForbidden", "Exclusive mode is not allowed for this device (Windows sound settings)")),
            "exclusive mode is not allowed for this device (Windows sound settings)".into(),
        ),
        _ => (K::Other, None, format!("{e}")),
    };
    anyhow::Error::new(OutputError { kind, hint, detail })
}

fn typed(kind: PlayerErrorKind, detail: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(OutputError::new(kind, detail))
}

fn setup(req: &OpenRequest) -> anyhow::Result<Setup> {
    let en = enumerator()?;
    let dev = get_device(&en, req.device_id.as_deref()).map_err(|e| typed(PlayerErrorKind::DeviceLost, format!("{e:#}")))?;
    let id = device_id(&dev)?;
    let name = device_name(&dev);
    let activate = || -> anyhow::Result<IAudioClient> { unsafe { dev.Activate::<IAudioClient>(CLSCTX_ALL, None) }.map_err(dev_err) };
    let mut client = activate()?;
    let (rate, ch, sample, supported) = match req.mode {
        OutputMode::Shared => {
            let mix = unsafe { client.GetMixFormat()? };
            let parsed = unsafe { parse_format(mix) };
            let res = unsafe {
                client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, BUFFER_SHARED_HNS, 0, mix, None)
            };
            unsafe { CoTaskMemFree(Some(mix as *const _)) };
            res.map_err(dev_err)?;
            let (rate, ch, sample) = parsed?;
            (rate, ch, sample, Vec::new())
        }
        OutputMode::Exclusive => {
            // Devices rarely accept mono; stereo is still bit-perfect for mono sources (L = R).
            let mut ch = req.src_channels.max(2);
            let mut supported = probe_rates(&client, ch);
            if supported.is_empty() && ch != 2 {
                ch = 2;
                supported = probe_rates(&client, ch);
            }
            if supported.is_empty() {
                return Err(typed(PlayerErrorKind::DeviceFormat, "device supports no exclusive-mode PCM format"));
            }
            let rate = super::choose_exclusive_rate(req.src_rate, &supported);
            let (f, sample) = exclusive_format(&client, rate, ch)
                .ok_or_else(|| typed(PlayerErrorKind::DeviceFormat, format!("no exclusive format at {rate} Hz")))?;
            let mut min_p = 0i64;
            let mut def_p = 0i64;
            unsafe { client.GetDevicePeriod(Some(&mut def_p), Some(&mut min_p))? };
            let mut period = PERIOD_EXCLUSIVE_HNS.max(min_p);
            let fp = &f as *const _ as *const WAVEFORMATEX;
            let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
            let mut r = unsafe { client.Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, flags, period, period, fp, None) };
            // Re-opening right after closing (rate change between tracks) can briefly report the
            // device as busy while the driver finishes releasing our previous stream.
            for attempt in 1..=3 {
                match &r {
                    Err(e) if e.code() == E_IN_USE => {
                        log::info!("WASAPI: exclusive open says the device is in use — retry {attempt}/3 in 60 ms");
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        client = activate()?;
                        r = unsafe { client.Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, flags, period, period, fp, None) };
                    }
                    _ => break,
                }
            }
            if let Err(e) = &r {
                if e.code() == E_NOT_ALIGNED {
                    let frames = unsafe { client.GetBufferSize()? };
                    period = (10_000_000.0 * frames as f64 / rate as f64 + 0.5) as i64;
                    client = activate()?;
                    r = unsafe { client.Initialize(AUDCLNT_SHAREMODE_EXCLUSIVE, flags, period, period, fp, None) };
                }
            }
            r.map_err(dev_err)?;
            (rate, ch, sample, supported)
        }
    };
    let event = unsafe { CreateEventW(None, false, false, PCWSTR::null())? };
    // From here on a failure must give the event handle back.
    let rest = (|| -> anyhow::Result<(u32, IAudioRenderClient)> {
        unsafe {
            client.SetEventHandle(event).map_err(dev_err)?;
            Ok((client.GetBufferSize().map_err(dev_err)?, client.GetService().map_err(dev_err)?))
        }
    })();
    let (buffer_frames, render) = match rest {
        Ok(v) => v,
        Err(e) => {
            unsafe {
                let _ = CloseHandle(event);
            }
            return Err(e);
        }
    };
    // Diagnostics only (never fatal): the wake-up period and the latency the device reports.
    let period_frames = match req.mode {
        OutputMode::Exclusive => buffer_frames,
        OutputMode::Shared => {
            let mut def_p = 0i64;
            match unsafe { client.GetDevicePeriod(Some(&mut def_p), None) } {
                Ok(()) => hns_to_frames(def_p, rate),
                Err(_) => 0,
            }
        }
    };
    let latency_frames = unsafe { client.GetStreamLatency() }.map_or(0, |hns| hns_to_frames(hns, rate));
    Ok(Setup {
        client,
        render,
        event,
        buffer_frames,
        period_frames,
        latency_frames,
        fmt: OpenedFormat {
            device_id: id,
            device_name: name,
            mode: req.mode,
            rate,
            channels: ch,
            sample,
            supported_rates: supported,
        },
    })
}

pub(crate) struct WasapiStream {
    fmt: OpenedFormat,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl OutputStream for WasapiStream {
    fn format(&self) -> &OpenedFormat {
        &self.fmt
    }

    fn close(self: Box<Self>) {
        // `Drop` stops the thread and releases the device
    }
}

impl Drop for WasapiStream {
    /// However the stream goes away (also when the controller is unwinding from a panic), the
    /// device is released — an exclusive stream left behind would block every other application.
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub(crate) fn open(
    req: &OpenRequest,
    make: &mut dyn FnMut(&OpenedFormat) -> Renderer,
    faults: Sender<OutputError>,
) -> anyhow::Result<Box<dyn OutputStream>> {
    let (fmt_tx, fmt_rx) = bounded::<anyhow::Result<OpenedFormat>>(1);
    let (r_tx, r_rx) = bounded::<Renderer>(1);
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    let req2 = OpenRequest {
        device_id: req.device_id.clone(),
        mode: req.mode,
        src_rate: req.src_rate,
        src_channels: req.src_channels,
    };
    let thread = std::thread::Builder::new().name("riff-wasapi".into()).spawn(move || {
        let _com = com();
        let s = match setup(&req2) {
            Ok(s) => {
                let _ = fmt_tx.send(Ok(s.fmt.clone()));
                s
            }
            Err(e) => {
                let _ = fmt_tx.send(Err(e));
                return;
            }
        };
        let Ok(mut r) = r_rx.recv() else {
            unsafe {
                let _ = CloseHandle(s.event);
            }
            return;
        };
        let mut task = 0u32;
        let mmcss = unsafe { AvSetMmThreadCharacteristicsW(windows::core::w!("Pro Audio"), &mut task) }.ok();
        r.shared().cb.begin(s.fmt.rate, s.buffer_frames, s.period_frames, s.latency_frames);
        log::info!(
            "WASAPI stream: {:?} {} Hz {} ch {:?}, buffer {} frames ({:.1} ms), period {} frames ({:.1} ms), device latency {:.1} ms, MMCSS {}",
            s.fmt.mode,
            s.fmt.rate,
            s.fmt.channels,
            s.fmt.sample,
            s.buffer_frames,
            s.buffer_frames as f64 * 1000.0 / s.fmt.rate as f64,
            s.period_frames,
            s.period_frames as f64 * 1000.0 / s.fmt.rate as f64,
            s.latency_frames as f64 * 1000.0 / s.fmt.rate as f64,
            if mmcss.is_some() { "on" } else { "OFF" },
        );
        // No denormal slow path on the real-time thread (silence decaying through the biquads).
        crate::dsp::flush_denormals_on_this_thread();
        // A panic in the loop is reported as a fault (the controller pauses and retries) and the
        // device is still released below — never a dead thread holding the DAC.
        let mut failed: Option<anyhow::Error> = None;
        super::guard_render_loop(Some(&faults), || {
            if let Err(e) = render_loop(&s, &mut r, &stop2) {
                failed = Some(e);
            }
        });
        if let Some(e) = failed {
            log::error!("WASAPI: {e:#}");
            let _ = faults.send(OutputError::of(&e));
        }
        unsafe {
            let _ = s.client.Stop();
            if let Some(h) = mmcss {
                let _ = AvRevertMmThreadCharacteristics(h);
            }
            let _ = CloseHandle(s.event);
        }
    })?;
    match fmt_rx.recv() {
        Ok(Ok(fmt)) => {
            let r = make(&fmt);
            let _ = r_tx.send(r);
            Ok(Box::new(WasapiStream { fmt, stop, thread: Some(thread) }))
        }
        Ok(Err(e)) => {
            let _ = thread.join();
            Err(e)
        }
        Err(_) => {
            let _ = thread.join();
            Err(anyhow!("WASAPI thread died during setup"))
        }
    }
}

fn render_loop(s: &Setup, r: &mut Renderer, stop: &AtomicBool) -> anyhow::Result<()> {
    let ch = s.fmt.channels;
    let bpf = ch * s.fmt.sample.bytes();
    let exclusive = s.fmt.mode == OutputMode::Exclusive;
    let total = s.buffer_frames;
    let mut fbuf = vec![0f32; total as usize * ch];
    let mut conv = Converter::new(s.fmt.sample);
    let dither_ok = s.fmt.sample.valid_bits() <= 16;
    let err = dev_err;

    let mut fill = |frames: u32, queued: u32, r: &mut Renderer| -> anyhow::Result<()> {
        if frames == 0 {
            return Ok(());
        }
        let n = frames as usize * ch;
        r.render(&mut fbuf[..n], queued);
        unsafe {
            let p = s.render.GetBuffer(frames).map_err(err)?;
            let dst = std::slice::from_raw_parts_mut(p, frames as usize * bpf);
            conv.write(&fbuf[..n], dst, dither_ok && !r.last_exact);
            s.render.ReleaseBuffer(frames, 0).map_err(err)?;
        }
        Ok(())
    };

    // Prefill the whole buffer so the device starts with valid data.
    fill(total, 0, r)?;
    unsafe { s.client.Start().map_err(err)? };
    let mut stalls = 0u32;
    // Callback timing (`Player::render_stats`): two QueryPerformanceCounter reads and a few
    // relaxed atomic stores per period.
    let mut last_wake: Option<std::time::Instant> = None;
    while !stop.load(Ordering::Acquire) {
        let w = unsafe { WaitForSingleObject(s.event, 200) };
        if stop.load(Ordering::Acquire) {
            break;
        }
        if r.shared().inject_fault.load(Ordering::Relaxed) && r.shared().inject_fault.swap(false, Ordering::AcqRel) {
            return Err(typed(PlayerErrorKind::DeviceLost, "output device disconnected (simulated)"));
        }
        if w != WAIT_OBJECT_0 {
            stalls += 1;
            if stalls >= 20 {
                return Err(typed(PlayerErrorKind::DeviceLost, "output device stopped responding"));
            }
            // Probe for device loss even without events.
            unsafe { s.client.GetCurrentPadding().map_err(err)? };
            continue;
        }
        stalls = 0;
        let woke = std::time::Instant::now();
        if exclusive {
            fill(total, total, r)?;
        } else {
            let pad = unsafe { s.client.GetCurrentPadding().map_err(err)? };
            fill(total.saturating_sub(pad), pad, r)?;
        }
        let gap = last_wake.map_or(0, |t| woke.duration_since(t).as_nanos() as u64);
        last_wake = Some(woke);
        r.shared().cb.record(woke.elapsed().as_nanos() as u64, gap);
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Default-device change notifications.

#[windows_core::implement(IMMNotificationClient)]
struct Notif {
    tx: Sender<DeviceEvent>,
}

impl IMMNotificationClient_Impl for Notif_Impl {
    fn OnDeviceStateChanged(&self, _id: &PCWSTR, state: DEVICE_STATE) -> windows::core::Result<()> {
        let ev = if state == DEVICE_STATE_ACTIVE { DeviceEvent::Activated } else { DeviceEvent::ListChanged };
        let _ = self.tx.try_send(ev);
        Ok(())
    }
    fn OnDeviceAdded(&self, _id: &PCWSTR) -> windows::core::Result<()> {
        let _ = self.tx.try_send(DeviceEvent::ListChanged);
        Ok(())
    }
    fn OnDeviceRemoved(&self, _id: &PCWSTR) -> windows::core::Result<()> {
        let _ = self.tx.try_send(DeviceEvent::ListChanged);
        Ok(())
    }
    fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, _id: &PCWSTR) -> windows::core::Result<()> {
        if flow == eRender && role == eConsole {
            let _ = self.tx.try_send(DeviceEvent::DefaultChanged);
        }
        Ok(())
    }
    fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> windows::core::Result<()> {
        Ok(())
    }
}

/// Keeps an endpoint-notification registration alive. Create and drop on the same thread.
pub(crate) struct DeviceWatcher {
    en: IMMDeviceEnumerator,
    client: IMMNotificationClient,
    _com: Com,
}

impl DeviceWatcher {
    pub fn new(tx: Sender<DeviceEvent>) -> anyhow::Result<DeviceWatcher> {
        let c = com();
        let en = enumerator()?;
        let client: IMMNotificationClient = Notif { tx }.into();
        unsafe { en.RegisterEndpointNotificationCallback(&client)? };
        Ok(DeviceWatcher { en, client, _com: c })
    }
}

impl Drop for DeviceWatcher {
    fn drop(&mut self) {
        unsafe {
            let _ = self.en.UnregisterEndpointNotificationCallback(&self.client);
        }
    }
}
