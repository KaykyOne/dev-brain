mod audio;
mod connection;
mod speech;
mod whisper;

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
    time::Duration,
};

use audio::Recording;
use connection::Connection;
use eframe::egui::{
    self, Align, Button, Color32, Context, Frame, Layout, Margin, RichText, Stroke, TextEdit, Ui,
};

const INK: Color32 = Color32::from_rgb(24, 24, 27);
const MUTED: Color32 = Color32::from_rgb(100, 100, 108);
const LINE: Color32 = Color32::from_rgb(228, 228, 231);
const SURFACE: Color32 = Color32::from_rgb(250, 250, 250);
const RED: Color32 = Color32::from_rgb(185, 28, 28);

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Recordings,
    Connection,
}

struct Recorder {
    root: PathBuf,
    page: Page,
    session: Option<Recording>,
    finishing: Option<thread::JoinHandle<()>>,
    saved: Option<Receiver<std::io::Result<()>>>,
    library: Vec<PathBuf>,
    engine: speech::Engine,
    whisper_available: bool,
    retranscribing: bool,
    pending_delete: Option<PathBuf>,
    transcript: Option<(String, [String; 2])>,
    captions: Option<speech::Live>,
    notice: Option<String>,
    error: Option<String>,
    address: String,
    key: String,
    connection: Option<Connection>,
    login: Option<Receiver<Result<Connection, String>>>,
    login_error: Option<String>,
}

impl Recorder {
    fn new(context: &Context, root: PathBuf) -> Self {
        let mut style = (*context.style()).clone();
        style.spacing.item_spacing = egui::vec2(10.0, 10.0);
        style.spacing.button_padding = egui::vec2(13.0, 7.0);
        style.visuals = egui::Visuals::light();
        style.visuals.override_text_color = Some(INK);
        style.visuals.panel_fill = Color32::WHITE;
        style.visuals.extreme_bg_color = Color32::WHITE;
        style.visuals.widgets.inactive.bg_fill = SURFACE;
        style.visuals.widgets.inactive.weak_bg_fill = SURFACE;
        style.visuals.widgets.hovered.weak_bg_fill = Color32::from_gray(239);
        style.visuals.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, LINE);
        style.visuals.selection.bg_fill = Color32::from_rgb(216, 222, 245);
        context.set_style(style);

        let address = fs::read_to_string(root.join("devbrain-url")).unwrap_or_default();
        let whisper_available = root
            .with_file_name("recorder-speech")
            .join(whisper::MODEL)
            .is_file();
        let mut app = Self {
            root,
            page: Page::Recordings,
            session: None,
            finishing: None,
            saved: None,
            library: Vec::new(),
            engine: if whisper_available {
                speech::Engine::Whisper
            } else {
                speech::Engine::Vosk
            },
            whisper_available,
            retranscribing: false,
            pending_delete: None,
            transcript: None,
            captions: None,
            notice: None,
            error: None,
            address,
            key: String::new(),
            connection: None,
            login: None,
            login_error: None,
        };
        app.refresh_library();
        app
    }

    fn refresh_library(&mut self) {
        match fs::read_dir(&self.root) {
            Ok(entries) => {
                self.library = entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| {
                        audio::is_recording(&self.root, path)
                            && (path.join("microfone.wav").is_file()
                                || path.join("audio-do-pc.wav").is_file())
                    })
                    .collect();
                self.library.sort_unstable_by(|left, right| right.cmp(left));
            }
            Err(error) => self.error = Some(format!("Não foi possível ler as gravações. {error}")),
        }
    }

    fn start(&mut self) {
        self.error = None;
        self.notice = None;
        match Recording::start(&self.root, self.engine) {
            Ok(recording) => {
                self.captions = Some(recording.speech.live.clone());
                self.session = Some(recording);
            }
            Err(error) => self.error = Some(format!("Não foi possível iniciar a captura. {error}")),
        }
    }

    fn stop(&mut self, context: &Context) {
        if let Some(recording) = self.session.take() {
            let (send, receive) = mpsc::channel();
            let context = context.clone();
            self.saved = Some(receive);
            self.finishing = Some(thread::spawn(move || {
                let _ = send.send(recording.finish());
                context.request_repaint();
            }));
        }
    }

    fn retranscribe(&mut self, folder: PathBuf, context: &Context) {
        if !audio::is_recording(&self.root, &folder) {
            self.error = Some("Pasta de gravação inválida.".into());
            return;
        }
        self.error = None;
        self.notice = None;
        self.retranscribing = true;
        let assets = self.root.with_file_name("recorder-speech");
        let (send, receive) = mpsc::channel();
        self.saved = Some(receive);
        let context = context.clone();
        self.finishing = Some(thread::spawn(move || {
            let _ = send.send(whisper::retranscribe(&assets, &folder));
            context.request_repaint();
        }));
    }

    fn poll(&mut self, context: &Context) {
        if let Some(session) = self.session.as_mut() {
            context.request_repaint_after(Duration::from_millis(200));
            if let Err(error) = session.check() {
                self.error = Some(error.to_string());
                self.stop(context);
            } else if session.started.elapsed() >= Duration::from_secs(6 * 60 * 60) {
                self.stop(context);
            }
        }
        if let Some(result) = ready(&mut self.saved) {
            if let Some(captions) = self.captions.take()
                && let speech::Status::Failed(error) = &captions.lock().unwrap().status
            {
                self.notice = Some(format!(
                    "Áudio salvo. As legendas não puderam ser concluídas. {error}"
                ));
            }
            if let Some(worker) = self.finishing.take() {
                let _ = worker.join();
            }
            let retranscribing = std::mem::take(&mut self.retranscribing);
            match result {
                Ok(Ok(())) if retranscribing => {
                    self.notice =
                        Some("Nova transcrição salva. Abra «Ver Whisper» na gravação.".into())
                }
                Ok(Err(error)) if retranscribing => {
                    self.error = Some(format!("Não foi possível retranscrever. {error}"))
                }
                Ok(Ok(())) if self.error.is_none() && self.notice.is_none() => {
                    self.notice = Some("Gravação salva no computador.".into())
                }
                Ok(Err(error)) => {
                    let previous = self.error.take().unwrap_or_default();
                    self.error = Some(
                        format!("{previous} Falha ao salvar uma das trilhas. {error}")
                            .trim()
                            .to_owned(),
                    );
                }
                Err(_) => self.error = Some("A operação de salvamento foi interrompida.".into()),
                _ => {}
            }
            self.refresh_library();
        }
        if let Some(result) = ready(&mut self.login) {
            match result {
                Ok(Ok(connection)) => {
                    self.address = connection.server.to_string();
                    self.login_error = fs::write(self.root.join("devbrain-url"), &self.address)
                        .err()
                        .map(|error| format!("Conectado. O endereço não pôde ser salvo: {error}"));
                    self.connection = Some(connection);
                }
                Ok(Err(error)) => self.login_error = Some(error),
                Err(_) => {
                    self.login_error = Some("A verificação da conexão foi interrompida.".into())
                }
            }
        }
    }

    fn connect(&mut self, context: &Context) {
        self.login_error = None;
        let address = self.address.clone();
        let key = std::mem::take(&mut self.key);
        let (send, receive) = mpsc::channel();
        self.login = Some(receive);
        let context = context.clone();
        thread::spawn(move || {
            let _ = send.send(connection::login(&address, key.trim().to_owned()));
            context.request_repaint();
        });
    }

    fn recordings(&mut self, ui: &mut Ui, context: &Context) {
        heading(
            ui,
            "Gravações",
            "Capture o microfone e o áudio do computador em duas trilhas.",
        );
        card().show(ui, |ui| {
            ui.set_min_width((ui.available_width()).max(0.0));
            let recording = self.session.is_some();
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new("●")
                        .color(if recording { RED } else { MUTED })
                        .size(14.0),
                );
                ui.label(
                    RichText::new(if recording {
                        "Em gravação"
                    } else if self.retranscribing {
                        "Retranscrevendo com Whisper"
                    } else if self.saved.is_some() {
                        "Salvando"
                    } else {
                        "Pronto para gravar"
                    })
                    .strong(),
                );
            });
            let elapsed = self
                .session
                .as_ref()
                .map_or(0, |session| session.started.elapsed().as_secs());
            ui.label(
                RichText::new(format!(
                    "{:02}:{:02}:{:02}",
                    elapsed / 3600,
                    elapsed / 60 % 60,
                    elapsed % 60
                ))
                .monospace()
                .size(45.0),
            );
            ui.add_enabled_ui(!recording && self.saved.is_none(), |ui| {
                ui.horizontal(|ui| {
                    ui.label("Transcrição");
                    ui.selectable_value(&mut self.engine, speech::Engine::Vosk, "Vosk");
                    ui.add_enabled_ui(self.whisper_available, |ui| {
                        ui.selectable_value(&mut self.engine, speech::Engine::Whisper, "Whisper");
                    });
                });
            });
            ui.horizontal(|ui| {
                if recording {
                    if ui.add(primary("Encerrar e salvar", RED)).clicked() {
                        self.stop(context);
                    }
                } else if ui
                    .add_enabled(self.saved.is_none(), primary("Iniciar gravação", INK))
                    .clicked()
                {
                    self.start();
                }
                ui.label(RichText::new("Microfone padrão  ·  Saída padrão").color(MUTED));
            });
        });
        if let Some(error) = &self.error {
            ui.colored_label(RED, error);
        } else if let Some(notice) = &self.notice {
            ui.label(notice);
        }

        if let Some(captions) = &self.captions {
            let snapshot = captions.lock().unwrap().clone();
            live_captions(ui, &snapshot);
        }
        ui.add_space(14.0);
        let mut open = None;
        let mut rework = None;
        ui.horizontal(|ui| {
            ui.label(RichText::new("Biblioteca local").strong().size(19.0));
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if ui.button("Abrir pasta").clicked() {
                    open = Some(self.root.clone());
                }
                if ui.button("Atualizar").clicked() {
                    self.refresh_library();
                }
            });
        });
        if self.library.is_empty() {
            card().show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.label(RichText::new("Nenhuma gravação salva").strong());
                ui.label(
                    RichText::new("Suas reuniões aparecem aqui depois de gravar.").color(MUTED),
                );
            });
        }
        for folder in &self.library {
            card().show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.vertical(|ui| {
                        ui.label(RichText::new(recording_name(folder)).strong());
                        let seconds = fs::metadata(folder.join("microfone.wav"))
                            .map(|metadata| metadata.len().saturating_sub(44) / 96_000)
                            .or_else(|_| {
                                fs::metadata(folder.join("audio-do-pc.wav"))
                                    .map(|metadata| metadata.len().saturating_sub(44) / 192_000)
                            })
                            .unwrap_or_default();
                        ui.label(
                            RichText::new(format!(
                                "Local · {:02}:{:02}:{:02}",
                                seconds / 3600,
                                seconds / 60 % 60,
                                seconds % 60
                            ))
                            .color(MUTED),
                        );
                    });
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui
                            .add_enabled(
                                !self.retranscribing,
                                Button::new(RichText::new("Excluir").color(RED)),
                            )
                            .clicked()
                        {
                            self.pending_delete = Some(folder.clone());
                        }
                    });
                });
                ui.horizontal_wrapped(|ui| {
                    for (file, label) in [
                        ("microfone.wav", "Ouvir microfone"),
                        ("audio-do-pc.wav", "Ouvir áudio do PC"),
                    ] {
                        let path = folder.join(file);
                        if path.is_file() && ui.button(label).clicked() {
                            open = Some(path);
                        }
                    }
                    for (suffix, label) in
                        [(".txt", "Ver transcrição"), ("-whisper.txt", "Ver Whisper")]
                    {
                        let paths = audio::TRACKS
                            .each_ref()
                            .map(|track| folder.join(format!("{}{suffix}", track.name)));
                        if paths.iter().any(|path| path.is_file()) && ui.button(label).clicked() {
                            let texts =
                                paths.map(|path| fs::read_to_string(path).unwrap_or_default());
                            self.transcript = Some((recording_name(folder), texts));
                        }
                    }
                    if self.whisper_available
                        && ui
                            .add_enabled(
                                self.session.is_none() && self.saved.is_none(),
                                Button::new("Retranscrever"),
                            )
                            .clicked()
                    {
                        rework = Some(folder.clone());
                    }
                });
            });
        }
        if let Some(folder) = rework {
            self.retranscribe(folder, context);
        }
        if let Some(path) = open {
            if let Err(error) = open_local(&path) {
                self.error = Some(error.to_string());
            }
        }
    }

    fn overlays(&mut self, context: &Context) {
        if let Some(folder) = self.pending_delete.clone() {
            let modal = egui::Modal::new(egui::Id::new("delete-recording")).show(context, |ui| {
                ui.set_width(350.0);
                ui.heading("Excluir gravação?");
                ui.label(recording_name(&folder));
                ui.label("Os áudios e a transcrição serão apagados deste computador.");
                ui.horizontal(|ui| {
                    (
                        ui.button("Cancelar").clicked(),
                        ui.add(primary("Excluir gravação", RED)).clicked(),
                    )
                })
                .inner
            });
            let (cancelled, confirmed) = modal.inner;
            if confirmed {
                self.pending_delete = None;
                self.error = None;
                self.notice = None;
                match audio::delete_recording(&self.root, &folder) {
                    Ok(()) => self.notice = Some("Gravação excluída.".into()),
                    Err(error) => {
                        self.error = Some(format!("Não foi possível excluir a gravação. {error}"))
                    }
                }
                self.refresh_library();
            } else if cancelled || modal.should_close() {
                self.pending_delete = None;
            }
        }
        if let Some((name, texts)) = &self.transcript {
            let modal =
                egui::Modal::new(egui::Id::new("recording-transcript")).show(context, |ui| {
                    ui.set_width((context.screen_rect().width() - 80.0).min(660.0));
                    ui.heading("Transcrição");
                    ui.label(RichText::new(name).color(MUTED));
                    ui.columns(2, |columns| {
                        for (index, (label, text)) in ["Microfone", "Áudio do PC"]
                            .into_iter()
                            .zip(texts)
                            .enumerate()
                        {
                            columns[index].label(RichText::new(label).strong());
                            egui::ScrollArea::vertical()
                                .id_salt(index)
                                .max_height(290.0)
                                .show(&mut columns[index], |ui| {
                                    if text.trim().is_empty() {
                                        ui.label(
                                            RichText::new("Nenhuma fala reconhecida.").color(MUTED),
                                        );
                                    } else {
                                        ui.label(text);
                                    }
                                });
                        }
                    });
                    ui.button("Fechar").clicked()
                });
            if modal.inner || modal.should_close() {
                self.transcript = None;
            }
        }
    }

    fn connection(&mut self, ui: &mut Ui, context: &Context) {
        heading(
            ui,
            "Conexão com DevBrain",
            "Entre com uma chave de acesso do servidor que você usa.",
        );
        card().show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            if let Some(connection) = &self.connection {
                ui.label(
                    RichText::new("Conectado")
                        .strong()
                        .color(Color32::from_rgb(21, 110, 63)),
                );
                ui.label(connection.server.as_str());
                ui.label(
                    RichText::new(format!(
                        "{} projeto(s) acessível(is)",
                        connection.projects.len()
                    ))
                    .color(MUTED),
                );
                for project in &connection.projects {
                    ui.label(project);
                }
                if ui.button("Desconectar").clicked() {
                    self.connection = None;
                }
            } else {
                ui.add_enabled_ui(self.login.is_none(), |ui| {
                    ui.label(RichText::new("Servidor DevBrain").strong());
                    ui.horizontal(|ui| {
                        if ui.button("Usar servidor local").clicked() {
                            self.address = "http://localhost:3000".into();
                        }
                        ui.label(RichText::new("Ou informe o domínio remoto abaixo.").color(MUTED));
                    });
                    ui.add(
                        TextEdit::singleline(&mut self.address)
                            .hint_text("https://devbrain.exemplo.com")
                            .desired_width(520.0),
                    );
                    ui.label(RichText::new("Chave de acesso").strong());
                    ui.add(
                        TextEdit::singleline(&mut self.key)
                            .password(true)
                            .hint_text("dvb_…")
                            .desired_width(520.0),
                    );
                    ui.label(
                        RichText::new("A chave fica apenas nesta sessão do aplicativo.")
                            .color(MUTED),
                    );
                    if ui
                        .add_enabled(
                            !self.address.trim().is_empty() && !self.key.trim().is_empty(),
                            primary("Entrar", INK),
                        )
                        .clicked()
                    {
                        self.connect(context);
                    }
                });
                if self.login.is_some() {
                    ui.horizontal(|ui| {
                        ui.spinner();
                        ui.label("Verificando conexão…");
                    });
                }
            }
            if let Some(error) = &self.login_error {
                ui.colored_label(RED, error);
            }
        });
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        if let Some(recording) = self.session.take() {
            let _ = recording.finish();
        }
        if let Some(worker) = self.finishing.take() {
            let _ = worker.join();
        }
    }
}

impl eframe::App for Recorder {
    fn update(&mut self, context: &Context, _: &mut eframe::Frame) {
        self.poll(context);
        egui::SidePanel::left("navigation")
            .exact_width(205.0)
            .resizable(false)
            .frame(
                Frame::new()
                    .fill(SURFACE)
                    .stroke(Stroke::new(1.0_f32, LINE))
                    .inner_margin(Margin::same(18)),
            )
            .show(context, |ui| {
                ui.label(RichText::new("DevBrain").size(20.0).strong());
                ui.label(RichText::new("Recorder").size(15.0).color(MUTED));
                ui.add_space(17.0);
                for (page, name) in [
                    (Page::Recordings, "Gravações"),
                    (Page::Connection, "Conexão"),
                ] {
                    if ui
                        .add_sized(
                            [ui.available_width(), 36.0],
                            Button::new(name).selected(page == self.page),
                        )
                        .clicked()
                    {
                        self.page = page;
                    }
                }
                ui.with_layout(Layout::bottom_up(Align::LEFT), |ui| {
                    ui.label(
                        RichText::new(if self.connection.is_some() {
                            "DevBrain conectado"
                        } else {
                            "Modo local"
                        })
                        .color(MUTED),
                    );
                    if self.session.is_some() {
                        ui.colored_label(RED, "●  Gravando");
                    }
                });
            });
        egui::CentralPanel::default()
            .frame(
                Frame::new()
                    .fill(Color32::WHITE)
                    .inner_margin(Margin::same(28)),
            )
            .show(context, |ui| {
                egui::ScrollArea::vertical().show(ui, |ui| match self.page {
                    Page::Recordings => self.recordings(ui, context),
                    Page::Connection => self.connection(ui, context),
                });
            });
        self.overlays(context);
    }
}

fn live_captions(ui: &mut Ui, snapshot: &speech::Snapshot) {
    card().show(ui, |ui| {
        ui.set_min_width(ui.available_width());
        ui.label(RichText::new("Transcrição ao vivo").strong().size(17.0));
        match &snapshot.status {
            speech::Status::Loading => {
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.label("Carregando português…");
                });
            }
            speech::Status::Failed(error) => {
                ui.colored_label(RED, format!("Legendas indisponíveis. {error}"));
            }
            _ => {}
        }
        ui.columns(2, |columns| {
            for (index, label) in ["Microfone", "Áudio do PC"].into_iter().enumerate() {
                columns[index].label(RichText::new(label).strong());
                let caption = &snapshot.tracks[index];
                egui::ScrollArea::vertical()
                    .id_salt(("live", index))
                    .max_height(118.0)
                    .stick_to_bottom(true)
                    .show(&mut columns[index], |ui| {
                        for line in &caption.lines {
                            ui.label(line);
                        }
                        if !caption.partial.is_empty() {
                            ui.label(RichText::new(&caption.partial).italics().color(MUTED));
                        } else if caption.lines.is_empty() {
                            ui.label(RichText::new("Aguardando fala…").color(MUTED));
                        }
                    });
            }
        });
    });
}

fn primary(label: &str, fill: Color32) -> Button<'_> {
    Button::new(RichText::new(label).color(Color32::WHITE).strong())
        .fill(fill)
        .stroke(Stroke::NONE)
        .corner_radius(6)
}

fn card() -> Frame {
    Frame::new()
        .fill(Color32::WHITE)
        .stroke(Stroke::new(1.0_f32, LINE))
        .corner_radius(9)
        .inner_margin(Margin::same(17))
}

fn heading(ui: &mut Ui, title: &str, description: &str) {
    ui.heading(RichText::new(title).strong().size(31.0));
    ui.label(RichText::new(description).color(MUTED).size(15.0));
    ui.add_space(12.0);
}

fn ready<T>(slot: &mut Option<Receiver<T>>) -> Option<Result<T, TryRecvError>> {
    let result = slot.as_ref()?.try_recv();
    if matches!(result, Err(TryRecvError::Empty)) {
        return None;
    }
    *slot = None;
    Some(result)
}

fn recording_name(path: &Path) -> String {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("Gravação");
    name.strip_prefix("reuniao-")
        .and_then(|value| value.parse().ok())
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|date| {
            format!(
                "Gravação de {}",
                date.with_timezone(&chrono::Local)
                    .format("%d/%m/%Y · %H:%M")
            )
        })
        .unwrap_or_else(|| name.to_owned())
}

fn open_local(path: &Path) -> std::io::Result<()> {
    let mut process = Command::new("xdg-open").arg(path).spawn()?;
    thread::spawn(move || {
        let _ = process.wait();
    });
    Ok(())
}

fn main() -> eframe::Result {
    let root = audio::recordings().map_err(|error| eframe::Error::AppCreation(Box::new(error)))?;
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1000.0, 690.0])
            .with_min_inner_size([720.0, 480.0])
            .with_app_id("devbrain-gravador-reunioes"),
        ..Default::default()
    };
    eframe::run_native(
        "DevBrain Recorder",
        options,
        Box::new(|cc| Ok(Box::new(Recorder::new(&cc.egui_ctx, root)))),
    )
}
