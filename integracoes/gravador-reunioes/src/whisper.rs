use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

use crate::{
    audio::{RATE, TRACKS, Track},
    speech::{Live, Status, downsample},
};

pub const MODEL: &str = "ggml-large-v3-turbo-q5_0.bin";
const LIVE_SECONDS: usize = 10;
const SAVED_SECONDS: usize = 25;

fn decoder(assets: &Path) -> io::Result<WhisperState> {
    let mut config = WhisperContextParameters::default();
    config.use_gpu(false).flash_attn(true);
    let model =
        WhisperContext::new_with_params(assets.join(MODEL), config).map_err(io::Error::other)?;
    model.create_state().map_err(io::Error::other)
}

fn decode(state: &mut WhisperState, pcm: &[u8], channels: usize) -> io::Result<String> {
    let mut samples = Vec::new();
    downsample(pcm, channels, &mut samples);
    let energy: f64 = samples
        .iter()
        .map(|&sample| f64::from(sample).powi(2))
        .sum();
    if samples.len() < 1_600 || energy < 625.0 * samples.len() as f64 {
        return Ok(String::new());
    }

    let audio: Vec<_> = samples
        .into_iter()
        .map(|sample| f32::from(sample) / 32768.0)
        .collect();
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    let threads = thread::available_parallelism()
        .map_or(2, usize::from)
        .min(6);
    params.set_n_threads(threads as i32);
    // The encoder advances in 20 ms frames. Keep padding around the audio
    // without encoding the entire 30-second window for a short live block.
    let context_frames = (audio.len().div_ceil(320) + 100).clamp(160, 1500);
    params.set_audio_ctx(context_frames as i32);
    params.set_language(Some("pt"));
    params.set_translate(false);
    params.set_no_context(true);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_print_special(false);
    state.full(params, &audio).map_err(io::Error::other)?;
    let mut text = String::new();
    for segment in state.as_iter() {
        text.push_str(&segment.to_str_lossy().map_err(io::Error::other)?);
    }
    Ok(text.trim().to_owned())
}

struct Input {
    file: File,
    remaining: u64,
    channels: usize,
    limit: usize,
}

impl Input {
    fn open(path: &Path, track: &Track, saved: bool) -> io::Result<Self> {
        let mut file = File::open(path)?;
        let channels = usize::from(track.channels);
        let mut remaining = u64::MAX;
        if saved {
            let mut header = [0_u8; 44];
            file.read_exact(&mut header)?;
            if &header[..4] != b"RIFF"
                || &header[8..16] != b"WAVEfmt "
                || &header[36..40] != b"data"
                || header[16..20] != 16_u32.to_le_bytes()
                || header[20..22] != 1_u16.to_le_bytes()
                || header[22..24] != track.channels.to_le_bytes()
                || header[24..28] != RATE.to_le_bytes()
                || header[34..36] != 16_u16.to_le_bytes()
            {
                return Err(io::Error::other("Formato WAV incompatível com o Recorder."));
            }
            remaining = u64::from(u32::from_le_bytes(header[40..44].try_into().unwrap()));
            if remaining > file.metadata()?.len().saturating_sub(44) {
                return Err(io::Error::other("O arquivo WAV está incompleto."));
            }
        }
        let seconds = if saved { SAVED_SECONDS } else { LIVE_SECONDS };
        Ok(Self {
            file,
            remaining,
            channels,
            limit: RATE as usize * 2 * channels * seconds,
        })
    }

    fn chunk(&mut self, final_chunk: bool, buffer: &mut Vec<u8>) -> io::Result<bool> {
        use std::io::Seek;
        let available = self
            .file
            .metadata()?
            .len()
            .saturating_sub(self.file.stream_position()?);
        let count = available.min(self.remaining).min(self.limit as u64) as usize;
        if count == 0 || (count < self.limit && !final_chunk) {
            return Ok(false);
        }
        buffer.resize(count, 0);
        self.file.read_exact(buffer)?;
        self.remaining -= count as u64;
        Ok(true)
    }
}

pub fn live(assets: &Path, folder: &Path, stopped: &AtomicBool, live: &Live) -> io::Result<()> {
    let mut state = decoder(assets)?;
    let mut inputs = [
        Input::open(&folder.join("microfone.pcm"), &TRACKS[0], false)?,
        Input::open(&folder.join("audio-do-pc.pcm"), &TRACKS[1], false)?,
    ];
    let mut outputs = [
        File::create(folder.join("microfone.txt"))?,
        File::create(folder.join("audio-do-pc.txt"))?,
    ];
    live.lock().unwrap().status = Status::Ready;
    let mut buffer = Vec::new();
    loop {
        let finishing = stopped.load(Ordering::Acquire);
        let mut processed = false;
        for (index, input) in inputs.iter_mut().enumerate() {
            if input.chunk(finishing, &mut buffer)? {
                processed = true;
                let text = decode(&mut state, &buffer, input.channels)?;
                if !text.is_empty() {
                    writeln!(outputs[index], "{text}")?;
                    let mut snapshot = live.lock().unwrap();
                    let lines = &mut snapshot.tracks[index].lines;
                    if lines.len() == 12 {
                        lines.pop_front();
                    }
                    lines.push_back(text);
                }
            }
        }
        if !processed {
            if finishing {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(150));
        }
    }
}

pub fn retranscribe(assets: &Path, folder: &Path) -> io::Result<()> {
    let mut state = decoder(assets)?;
    let mut buffer = Vec::new();
    let mut staging = Staging(Vec::new());
    for track in &TRACKS {
        let wav = folder.join(format!("{}.wav", track.name));
        if !wav.is_file() {
            continue;
        }
        let mut input = Input::open(&wav, track, true)?;
        let temporary = folder.join(format!(
            ".{}-whisper-{}.part",
            track.name,
            std::process::id()
        ));
        let mut output = File::options()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        staging.0.push((
            temporary,
            folder.join(format!("{}-whisper.txt", track.name)),
        ));
        while input.chunk(true, &mut buffer)? {
            let text = decode(&mut state, &buffer, input.channels)?;
            if !text.is_empty() {
                writeln!(output, "{text}")?;
            }
        }
        output.sync_all()?;
    }
    if staging.0.is_empty() {
        return Err(io::Error::other("Nenhuma faixa WAV disponível."));
    }
    for (temporary, destination) in &staging.0 {
        fs::rename(temporary, destination)?;
    }
    Ok(())
}

struct Staging(Vec<(PathBuf, PathBuf)>);

impl Drop for Staging {
    fn drop(&mut self) {
        for (temporary, _) in &self.0 {
            let _ = fs::remove_file(temporary);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    #[ignore = "requires the downloaded model and local speech fixtures"]
    fn separates_live_and_saved_transcripts() -> io::Result<()> {
        let assets = std::env::var_os("DEVBRAIN_TEST_WHISPER_ASSETS")
            .unwrap()
            .into();
        let folder = PathBuf::from(std::env::var_os("DEVBRAIN_TEST_WHISPER_FOLDER").unwrap());
        let now = Instant::now();
        let mut worker = crate::speech::Transcriber::start(
            assets,
            folder.clone(),
            crate::speech::Engine::Whisper,
        );
        let deadline = now + Duration::from_secs(90);
        let live = loop {
            let snapshot = worker.live.lock().unwrap().clone();
            if snapshot.tracks.iter().all(|lane| !lane.lines.is_empty()) {
                break snapshot;
            }
            if let Status::Failed(error) = snapshot.status {
                return Err(io::Error::other(error));
            }
            assert!(
                Instant::now() < deadline,
                "both live lanes should be populated"
            );
            thread::sleep(Duration::from_millis(50));
        };
        eprintln!("Both live tracks after {:.1}s", now.elapsed().as_secs_f32());
        assert_ne!(live.tracks[0].lines, live.tracks[1].lines);
        worker.finish();

        let assets = PathBuf::from(std::env::var_os("DEVBRAIN_TEST_WHISPER_ASSETS").unwrap());
        let now = Instant::now();
        let original = fs::read(folder.join("microfone.txt"))?;
        retranscribe(&assets, &folder)?;
        eprintln!("Two saved tracks in {:.1}s", now.elapsed().as_secs_f32());
        assert_eq!(fs::read(folder.join("microfone.txt"))?, original);
        let microphone = fs::read_to_string(folder.join("microfone-whisper.txt"))?;
        let output = fs::read_to_string(folder.join("audio-do-pc-whisper.txt"))?;
        assert!(!microphone.trim().is_empty() && !output.trim().is_empty());
        assert_ne!(microphone, output);
        Ok(())
    }
}
