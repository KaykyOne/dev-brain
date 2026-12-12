use std::{
    collections::VecDeque,
    ffi::{CStr, CString, c_char, c_int, c_void},
    fs::File,
    io::{self, Read, Write},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr::NonNull,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use libloading::Library;

use crate::audio::{RATE, TRACKS, Track};

const MODEL: &str = "vosk-model-small-pt-0.3";
const SPEECH_RATE: u32 = 16_000;
const FRAMES_PER_SAMPLE: usize = (RATE / SPEECH_RATE) as usize;

#[derive(Clone, Default)]
pub struct Caption {
    pub lines: VecDeque<String>,
    pub partial: String,
}

#[derive(Clone)]
pub enum Status {
    Loading,
    Ready,
    Finished,
    Failed(String),
}

#[derive(Clone)]
pub struct Snapshot {
    pub status: Status,
    pub tracks: [Caption; 2],
}

pub type Live = Arc<Mutex<Snapshot>>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Engine {
    Vosk,
    Whisper,
}

pub struct Transcriber {
    pub live: Live,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Transcriber {
    pub fn start(assets: PathBuf, folder: PathBuf, engine: Engine) -> Self {
        let live = Arc::new(Mutex::new(Snapshot {
            status: Status::Loading,
            tracks: Default::default(),
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let shared = live.clone();
        let done = stop.clone();
        let worker = thread::spawn(move || {
            let result = match engine {
                Engine::Vosk => transcribe(&assets, &folder, &done, &shared),
                Engine::Whisper => crate::whisper::live(&assets, &folder, &done, &shared),
            };
            shared.lock().unwrap().status = match result {
                Ok(()) => Status::Finished,
                Err(error) => Status::Failed(error.to_string()),
            };
        });
        Self {
            live,
            stop,
            worker: Some(worker),
        }
    }

    pub fn finish(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for Transcriber {
    fn drop(&mut self) {
        self.finish();
    }
}

type ModelNew = unsafe extern "C" fn(*const c_char) -> *mut c_void;
type RecognizerNew = unsafe extern "C" fn(*mut c_void, f32) -> *mut c_void;
type Free = unsafe extern "C" fn(*mut c_void);
type Accept = unsafe extern "C" fn(*mut c_void, *const i16, c_int) -> c_int;
type ResultJson = unsafe extern "C" fn(*mut c_void) -> *const c_char;

struct Vosk {
    _library: Library,
    model_new: ModelNew,
    model_free: Free,
    recognizer_new: RecognizerNew,
    recognizer_free: Free,
    accept: Accept,
    partial: ResultJson,
    result: ResultJson,
    final_result: ResultJson,
}

impl Vosk {
    fn load(path: &Path) -> io::Result<Self> {
        // The installer extracts this pinned native library and verifies the archive before installation.
        let library = unsafe { Library::new(path) }.map_err(io::Error::other)?;
        fn symbol<T: Copy>(library: &Library, name: &[u8]) -> io::Result<T> {
            // Callers use the signatures from vosk_api.h and keep the library alive in Vosk.
            unsafe { library.get::<T>(name) }
                .map(|symbol| *symbol)
                .map_err(io::Error::other)
        }
        Ok(Self {
            model_new: symbol(&library, b"vosk_model_new")?,
            model_free: symbol(&library, b"vosk_model_free")?,
            recognizer_new: symbol(&library, b"vosk_recognizer_new")?,
            recognizer_free: symbol(&library, b"vosk_recognizer_free")?,
            accept: symbol(&library, b"vosk_recognizer_accept_waveform_s")?,
            partial: symbol(&library, b"vosk_recognizer_partial_result")?,
            result: symbol(&library, b"vosk_recognizer_result")?,
            final_result: symbol(&library, b"vosk_recognizer_final_result")?,
            _library: library,
        })
    }
}

struct Handle<'a> {
    ptr: NonNull<c_void>,
    release: &'a Free,
}

impl Drop for Handle<'_> {
    fn drop(&mut self) {
        // The pointer was returned by Vosk and is released exactly once.
        unsafe { (self.release)(self.ptr.as_ptr()) };
    }
}

struct Lane<'a> {
    decoder: Handle<'a>,
    input: File,
    output: File,
    offset: u64,
    channels: usize,
}

impl<'a> Lane<'a> {
    fn open(vosk: &'a Vosk, model: &Handle<'a>, folder: &Path, track: &Track) -> io::Result<Self> {
        // The model lives until both recognizers are dropped.
        let ptr = unsafe { (vosk.recognizer_new)(model.ptr.as_ptr(), SPEECH_RATE as f32) };
        let decoder = Handle {
            ptr: NonNull::new(ptr)
                .ok_or_else(|| io::Error::other("Não foi possível iniciar o reconhecedor."))?,
            release: &vosk.recognizer_free,
        };
        Ok(Self {
            decoder,
            input: File::open(folder.join(format!("{}.pcm", track.name)))?,
            output: File::create(folder.join(format!("{}.txt", track.name)))?,
            offset: 0,
            channels: usize::from(track.channels),
        })
    }

    fn read_pcm(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let bytes_per_sample = self.channels * 2 * FRAMES_PER_SAMPLE;
        let available = self.input.metadata()?.len().saturating_sub(self.offset);
        let count = usize::try_from(available.min(buffer.len() as u64)).unwrap();
        let count = count - count % bytes_per_sample;
        self.input.read_exact(&mut buffer[..count])?;
        self.offset += count as u64;
        Ok(count)
    }

    fn publish(
        &mut self,
        json: ResultJson,
        final_text: bool,
        live: &Live,
        index: usize,
    ) -> io::Result<()> {
        // The result remains valid until the next API call on this recognizer.
        let data = unsafe { json(self.decoder.ptr.as_ptr()) };
        if data.is_null() {
            return Err(io::Error::other("O reconhecedor não retornou texto."));
        }
        let result: serde_json::Value =
            serde_json::from_slice(unsafe { CStr::from_ptr(data) }.to_bytes())?;
        let field = if final_text { "text" } else { "partial" };
        let text = result[field].as_str().unwrap_or_default().trim();
        if final_text && !text.is_empty() {
            writeln!(self.output, "{text}")?;
        }
        let mut snapshot = live.lock().unwrap();
        let caption = &mut snapshot.tracks[index];
        if final_text {
            caption.partial.clear();
            if !text.is_empty() {
                if caption.lines.len() == 12 {
                    caption.lines.pop_front();
                }
                caption.lines.push_back(text.to_owned());
            }
        } else {
            caption.partial = text.to_owned();
        }
        Ok(())
    }
}

fn transcribe(assets: &Path, folder: &Path, stopped: &AtomicBool, live: &Live) -> io::Result<()> {
    if !assets.join("libvosk.so").is_file() || !assets.join(MODEL).is_dir() {
        return Err(io::Error::other(
            "Instale o modelo local de português para ativar as legendas.",
        ));
    }
    let vosk = Vosk::load(&assets.join("libvosk.so"))?;
    let model_path = CString::new(assets.join(MODEL).as_os_str().as_bytes())?;
    // The path is a NUL-terminated string and used only for this call.
    let model = Handle {
        ptr: NonNull::new(unsafe { (vosk.model_new)(model_path.as_ptr()) }).ok_or_else(|| {
            io::Error::other("O modelo local de português não pôde ser carregado.")
        })?,
        release: &vosk.model_free,
    };
    let mut lanes = [
        Lane::open(&vosk, &model, folder, &TRACKS[0])?,
        Lane::open(&vosk, &model, folder, &TRACKS[1])?,
    ];
    live.lock().unwrap().status = Status::Ready;
    let mut buffer = [0_u8; 19_200];
    let mut mono = Vec::with_capacity(buffer.len() / 6);
    loop {
        let capture_finished = stopped.load(Ordering::Acquire);
        let mut received = false;
        for (index, lane) in lanes.iter_mut().enumerate() {
            let count = lane.read_pcm(&mut buffer)?;
            if count == 0 {
                continue;
            }
            received = true;
            downsample(&buffer[..count], lane.channels, &mut mono);
            // Vosk reads exactly the supplied count of signed 16-bit samples.
            match unsafe {
                (vosk.accept)(
                    lane.decoder.ptr.as_ptr(),
                    mono.as_ptr(),
                    mono.len() as c_int,
                )
            } {
                0 => lane.publish(vosk.partial, false, live, index)?,
                1 => lane.publish(vosk.result, true, live, index)?,
                _ => return Err(io::Error::other("Falha no reconhecimento de fala.")),
            }
        }
        if !received {
            if capture_finished {
                break;
            }
            thread::sleep(Duration::from_millis(70));
        }
    }
    for (index, lane) in lanes.iter_mut().enumerate() {
        lane.publish(vosk.final_result, true, live, index)?;
    }
    Ok(())
}

pub(crate) fn downsample(pcm: &[u8], channels: usize, output: &mut Vec<i16>) {
    output.clear();
    let samples = channels * FRAMES_PER_SAMPLE;
    output.extend(pcm.chunks_exact(samples * 2).map(|frames| {
        let sum: i32 = frames
            .chunks_exact(2)
            .map(|sample| i32::from(i16::from_le_bytes([sample[0], sample[1]])))
            .sum();
        (sum / samples as i32) as i16
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixes_stereo_and_resamples_for_recognition() {
        let pcm: Vec<_> = [
            100_i16, 200, 300, 400, 500, 600, -10, -20, -30, -40, -50, -60,
        ]
        .into_iter()
        .flat_map(i16::to_le_bytes)
        .collect();
        let mut samples = Vec::new();
        downsample(&pcm, 2, &mut samples);
        assert_eq!(samples, [350, -35]);
        downsample(&pcm, 1, &mut samples);
        assert_eq!(samples, [200, 500, -20, -50]);
    }

    #[test]
    #[ignore = "requires a Vosk installation and speech fixtures"]
    fn recognizes_two_separate_streams() -> io::Result<()> {
        let assets = PathBuf::from(std::env::var_os("DEVBRAIN_TEST_SPEECH_ASSETS").unwrap());
        let folder = PathBuf::from(std::env::var_os("DEVBRAIN_TEST_SPEECH_FOLDER").unwrap());
        let mut worker = Transcriber::start(assets, folder.clone(), Engine::Vosk);
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        let visible_while_recording = loop {
            let state = worker.live.lock().unwrap();
            if state
                .tracks
                .iter()
                .all(|track| !track.partial.is_empty() || !track.lines.is_empty())
            {
                break true;
            }
            if matches!(state.status, Status::Failed(_)) || std::time::Instant::now() >= deadline {
                break false;
            }
            drop(state);
            thread::sleep(Duration::from_millis(30));
        };
        worker.finish();
        let state = worker.live.lock().unwrap();
        assert!(
            matches!(state.status, Status::Finished),
            "{}",
            match &state.status {
                Status::Failed(error) => error.as_str(),
                _ => "transcription did not finish",
            }
        );
        assert!(
            visible_while_recording,
            "both tracks should show captions before stopping"
        );
        let microphone = std::fs::read_to_string(folder.join("microfone.txt"))?;
        let output = std::fs::read_to_string(folder.join("audio-do-pc.txt"))?;
        assert!(!microphone.trim().is_empty());
        assert!(!output.trim().is_empty());
        assert_ne!(microphone, output);
        Ok(())
    }
}
