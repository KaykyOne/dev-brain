# DevBrain Recorder

Aplicativo desktop em Rust com interface egui e captura de áudio no Linux pelo PipeWire/PulseAudio.
A compilação requer Rust, CMake e um compilador C++.

```sh
WHISPER_DONT_GENERATE_BINDINGS=1 cargo build --release --locked
sh prepare-speech-linux.sh /tmp/devbrain-recorder-speech
sh install-linux.sh target/release/gravador-reunioes /tmp/devbrain-recorder-speech
```

Abra **DevBrain Recorder** pelo menu de aplicativos. A tela **Gravações** controla a captura e dá acesso à biblioteca local. A captura usa o microfone e a saída padrão do computador. Cada reunião gera duas trilhas WAV disponíveis para reprodução pela biblioteca. As gravações da primeira versão continuam na mesma pasta.

**Transcrição ao vivo** reconhece fala em português com Vosk. A janela mostra as legendas por origem e salva cada uma em um arquivo de texto. Após a gravação, **Ver transcrição** abre as duas trilhas de texto. **Excluir** pede confirmação e apaga os arquivos locais daquela gravação.

Para instalar o Whisper junto com o Recorder:

```sh
sh prepare-whisper-linux.sh /tmp/devbrain-recorder-whisper
sh install-linux.sh target/release/gravador-reunioes /tmp/devbrain-recorder-whisper
```

O Whisper usa o modelo local `large-v3-turbo Q5_0` (574 MB), selecionado automaticamente ao abrir se o modelo estiver instalado. **Vosk** continua disponível no seletor. O Whisper mostra texto por trilha em blocos de 10 segundos e conclui os trechos restantes ao salvar. **Retranscrever** usa blocos mais longos e salva uma versão separada do texto, acessível em **Ver Whisper**.

A preparação da transcrição com Vosk baixa o modelo de português e a biblioteca Vosk para Linux x86-64. Após a instalação, o reconhecimento funciona offline. A captura de áudio funciona também quando o modelo não está instalado.

Em **Conexão**, informe o endereço do seu DevBrain e uma chave de acesso `dvb_…` daquele servidor. **Usar servidor local** preenche `http://localhost:3000`, que você pode editar. Servidores remotos usam HTTPS. O login valida a chave em `GET /api/tasks/projects` e lista os projetos disponíveis. O endereço é salvo e a chave fica em memória durante a sessão do aplicativo.

A gravação e a biblioteca funcionam offline. Os arquivos ficam em `${XDG_DATA_HOME:-$HOME/.local/share}/devbrain/gravador-reunioes/`. A conexão atual atende à autenticação. Captura para Windows e resumos continuam planejados.
