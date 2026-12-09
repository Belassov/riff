//! Windows System Media Transport Controls: media keys, the Windows volume/media flyout with cover art,
//! and lock-screen controls. One instance bound to the main window HWND.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaButton {
    Play,
    Pause,
    Stop,
    Next,
    Previous,
}

pub struct NowPlayingMeta<'a> {
    pub title: &'a str,
    pub artist: &'a str,
    pub album: &'a str,
    pub cover_jpeg: Option<Vec<u8>>,
}

#[cfg(windows)]
mod imp {
    use super::*;
    use windows::core::{factory, HSTRING};
    use windows::Foundation::{TimeSpan, TypedEventHandler};
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs, SystemMediaTransportControls,
        SystemMediaTransportControlsButton, SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::ISystemMediaTransportControlsInterop;

    pub struct Smtc {
        smtc: SystemMediaTransportControls,
    }

    // SMTC objects are agile COM objects; safe to use from any thread.
    unsafe impl Send for Smtc {}
    unsafe impl Sync for Smtc {}

    impl Smtc {
        pub fn new(
            hwnd: isize,
            on_button: impl Fn(MediaButton) + Send + Sync + 'static,
            on_seek: impl Fn(f64) + Send + Sync + 'static,
        ) -> windows::core::Result<Self> {
            let interop = factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()?;
            let smtc: SystemMediaTransportControls = unsafe { interop.GetForWindow(HWND(hwnd as *mut _))? };
            smtc.SetIsEnabled(true)?;
            smtc.SetIsPlayEnabled(true)?;
            smtc.SetIsPauseEnabled(true)?;
            smtc.SetIsStopEnabled(true)?;
            smtc.SetIsNextEnabled(true)?;
            smtc.SetIsPreviousEnabled(true)?;
            smtc.ButtonPressed(&TypedEventHandler::<SystemMediaTransportControls, SystemMediaTransportControlsButtonPressedEventArgs>::new(
                move |_, args| {
                    if let Some(a) = args.as_ref() {
                        let b = match a.Button()? {
                            SystemMediaTransportControlsButton::Play => Some(MediaButton::Play),
                            SystemMediaTransportControlsButton::Pause => Some(MediaButton::Pause),
                            SystemMediaTransportControlsButton::Stop => Some(MediaButton::Stop),
                            SystemMediaTransportControlsButton::Next => Some(MediaButton::Next),
                            SystemMediaTransportControlsButton::Previous => Some(MediaButton::Previous),
                            _ => None,
                        };
                        if let Some(b) = b {
                            on_button(b);
                        }
                    }
                    Ok(())
                },
            ))?;
            smtc.PlaybackPositionChangeRequested(&TypedEventHandler::<
                SystemMediaTransportControls,
                PlaybackPositionChangeRequestedEventArgs,
            >::new(move |_, args| {
                if let Some(a) = args.as_ref() {
                    let sec = (a.RequestedPlaybackPosition()?.Duration as f64 / 10_000_000.0).max(0.0);
                    on_seek(sec);
                }
                Ok(())
            }))?;
            Ok(Self { smtc })
        }

        pub fn set_status(&self, playing: Option<bool>) {
            let s = match playing {
                Some(true) => MediaPlaybackStatus::Playing,
                Some(false) => MediaPlaybackStatus::Paused,
                None => MediaPlaybackStatus::Stopped,
            };
            let _ = self.smtc.SetPlaybackStatus(s);
        }

        /// «Changing»: the next track is selected but not audible yet (a slow source is still
        /// being opened) — Windows does not run the position forward in this state.
        pub fn set_changing(&self) {
            let _ = self.smtc.SetPlaybackStatus(MediaPlaybackStatus::Changing);
        }

        pub fn set_meta(&self, m: &NowPlayingMeta) -> windows::core::Result<()> {
            let u = self.smtc.DisplayUpdater()?;
            u.SetType(MediaPlaybackType::Music)?;
            let mp = u.MusicProperties()?;
            mp.SetTitle(&HSTRING::from(m.title))?;
            mp.SetArtist(&HSTRING::from(m.artist))?;
            mp.SetAlbumTitle(&HSTRING::from(m.album))?;
            if let Some(bytes) = &m.cover_jpeg {
                let stream = InMemoryRandomAccessStream::new()?;
                let w = DataWriter::CreateDataWriter(&stream)?;
                w.WriteBytes(bytes)?;
                w.StoreAsync()?.join()?;
                w.DetachStream()?;
                stream.Seek(0)?;
                u.SetThumbnail(&RandomAccessStreamReference::CreateFromStream(&stream)?)?;
            } else {
                u.SetThumbnail(None)?;
            }
            u.Update()
        }

        pub fn set_timeline(&self, position_s: f64, duration_s: f64) {
            let tl = (|| -> windows::core::Result<()> {
                let t = SystemMediaTransportControlsTimelineProperties::new()?;
                let ts = |s: f64| TimeSpan { Duration: (s.max(0.0) * 10_000_000.0) as i64 };
                t.SetStartTime(ts(0.0))?;
                t.SetMinSeekTime(ts(0.0))?;
                t.SetEndTime(ts(duration_s))?;
                t.SetMaxSeekTime(ts(duration_s))?;
                t.SetPosition(ts(position_s))?;
                self.smtc.UpdateTimelineProperties(&t)
            })();
            let _ = tl;
        }
    }
}

#[cfg(windows)]
pub use imp::Smtc;
