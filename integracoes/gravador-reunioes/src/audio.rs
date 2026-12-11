use std::{
    env, fs,
    io::{self, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub(crate) const RATE: u32 = 48_000;

pub(crate) struct Track {
    pub(crate) name: &'static str,
    source: &'static str,
    pub(crate) channels: u16,
}

pub(crate) const TRACKS: [Track; 2] = [
    Track {
        name: "microfone",
        source: "@DEFAULT_SOURCE@",
        channels: 1,
    },
    Track {
        name: "audio-do-pc",
        source: "@DEFAULT_MONITOR@",
        channels: 2,
    },
];

pub fn recordings() -> io::Result<PathBuf> {
    let data = env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .ok_or_else(|| io::Error::other("Pasta pessoal indisponível"))?;
    let path = data.join("devbrain/gravador-reunioes");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)?;
    Ok(path)
}

pub fn is_recording(root: &Path, folder: &Path) -> bool {
    folder.parent() == Some(root)
        && folder
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix("reuniao-"))
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
        && folder
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.file_type().is_dir())
}

pub fn delete_recording(root: &Path, folder: &Path) -> io::Result<()> {
    if !is_recording(root, folder) {
        return Err(io::Error::other("Pasta de gravação inválida."));
    }
    fs::remove_dir_all(folder)
}

fn start_track(track: &Track, source: &str, folder: &Path) -> io::Result<Child> {
    let pcm = fs::File::create(folder.join(format!("{}.pcm", track.name)))?;
    let log = fs::File::create(folder.join(format!("{}.log", track.name)))?;
    Command::new("parecord")
        .args([
            "--raw",
            "--latency-msec=100",
            "--format=s16le",
            "--rate",
            &RATE.to_string(),
            "--channels",
            &track.channels.to_string(),
            "--device",
            source,
            "--client-name=DevBrain Recorder",
            "--stream-name",
            track.name,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::from(pcm))
        .stderr(Stdio::from(log))
        .spawn()
}

struct Capture(Vec<Child>);

impl Capture {
    fn stop(&mut self) {
        for process in &mut self.0 {
            let _ = process.kill();
        }
        for process in self.0.drain(..) {
            let mut process = process;
            let _ = process.wait();
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.stop();
    }
}

fn finish_track(track: &Track, folder: &Path) -> io::Result<()> {
    let path = folder.join(format!("{}.pcm", track.name));
    let mut pcm = fs::File::open(&path)?;
    let block = track.channels * 2;
    let bytes = pcm.metadata()?.len();
    let bytes = bytes - bytes % u64::from(block);
    let bytes = u32::try_from(bytes)
        .ok()
        .filter(|bytes| *bytes > 0 && *bytes <= u32::MAX - 36)
        .ok_or_else(|| io::Error::other(format!("Trilha {} vazia ou grande demais", track.name)))?;
    let temporary = folder.join(format!("{}.wav.part", track.name));
    let mut wav = io::BufWriter::new(fs::File::create(&temporary)?);

    wav.write_all(b"RIFF")?;
    wav.write_all(&(36 + bytes).to_le_bytes())?;
    wav.write_all(b"WAVEfmt ")?;
    wav.write_all(&16_u32.to_le_bytes())?;
    wav.write_all(&1_u16.to_le_bytes())?;
    wav.write_all(&track.channels.to_le_bytes())?;
    wav.write_all(&RATE.to_le_bytes())?;
    wav.write_all(&(RATE * u32::from(block)).to_le_bytes())?;
    wav.write_all(&block.to_le_bytes())?;
    wav.write_all(&16_u16.to_le_bytes())?;
    wav.write_all(b"data")?;
    wav.write_all(&bytes.to_le_bytes())?;
    io::copy(&mut io::Read::take(&mut pcm, u64::from(bytes)), &mut wav)?;
    wav.flush()?;
    wav.get_ref().sync_all()?;
    fs::rename(temporary, folder.join(format!("{}.wav", track.name)))?;
    fs::remove_file(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{thread, time::Duration};

    #[test]
    fn deletion_removes_audio_and_text_without_following_a_recording_symlink() -> io::Result<()> {
        let root = env::temp_dir().join(format!("devbrain-delete-test-{}", std::process::id()));
        fs::create_dir(&root)?;
        let recording = root.join("reuniao-100");
        fs::create_dir(&recording)?;
        fs::write(recording.join("microfone.wav"), "test audio")?;
        fs::write(recording.join("microfone.txt"), "test text")?;
        let alias = root.join("reuniao-200");
        std::os::unix::fs::symlink(&recording, &alias)?;
        assert!(delete_recording(&root, &alias).is_err());
        assert!(recording.join("microfone.txt").is_file());
        delete_recording(&root, &recording)?;
        assert!(!recording.exists());
        fs::remove_dir_all(&root)
    }

    #[test]
    #[ignore = "requires a running PipeWire/PulseAudio server and a test source"]
    fn captures_and_finalizes_two_tracks() -> io::Result<()> {
        let source = env::var("DEVBRAIN_TEST_SOURCE").map_err(io::Error::other)?;
        let folder = env::temp_dir().join(format!("devbrain-audio-test-{}", std::process::id()));
        fs::create_dir(&folder)?;
        let mut capture = Capture(Vec::new());
        for track in &TRACKS {
            capture.0.push(start_track(track, &source, &folder)?);
        }
        thread::sleep(Duration::from_secs(2));
        capture.stop();
        for track in &TRACKS {
            finish_track(track, &folder)?;
            let contents = fs::read(folder.join(format!("{}.wav", track.name)))?;
            assert_eq!(&contents[0..4], b"RIFF");
            assert_eq!(&contents[8..12], b"WAVE");
            assert_eq!(
                usize::try_from(u32::from_le_bytes(contents[40..44].try_into().unwrap())).unwrap(),
                contents.len() - 44
            );
            assert!(contents[44..].iter().any(|byte| *byte != 0));
        }
        fs::remove_dir_all(folder)
    }
}

pub struct Recording {
    pub started: Instant,
    pub folder: PathBuf,
    capture: Capture,
    pub(crate) speech: crate::speech::Transcriber,
}

impl Recording {
    pub fn start(root: &Path, engine: crate::speech::Engine) -> io::Result<Self> {
        let id = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_millis();
        let folder = root.join(format!("reuniao-{id}"));
        fs::DirBuilder::new().mode(0o700).create(&folder)?;
        let mut capture = Capture(Vec::new());
        for track in &TRACKS {
            capture.0.push(start_track(track, track.source, &folder)?);
        }
        let assets = root.with_file_name("recorder-speech");
        let speech = crate::speech::Transcriber::start(assets, folder.clone(), engine);
        Ok(Self {
            speech,
            started: Instant::now(),
            folder,
            capture,
        })
    }

    pub fn check(&mut self) -> io::Result<()> {
        for process in &mut self.capture.0 {
            if let Some(status) = process.try_wait()? {
                return Err(io::Error::other(format!(
                    "A captura foi interrompida ({status})"
                )));
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<()> {
        self.capture.stop();
        self.speech.finish();
        let errors: Vec<_> = TRACKS
            .iter()
            .filter_map(|track| finish_track(track, &self.folder).err())
            .map(|error| error.to_string())
            .collect();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(io::Error::other(format!(
                "{} • {}",
                errors.join(" · "),
                self.folder.display()
            )))
        }
    }
}
