#!/bin/sh
set -eu

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    printf 'Uso: %s caminho/do/binário [pasta-do-modelo]\n' "$0" >&2
    exit 2
fi

for program in parecord xdg-open curl; do
    if ! command -v "$program" >/dev/null; then
        printf 'Dependência ausente: %s\n' "$program" >&2
        exit 1
    fi
done

data_dir="${XDG_DATA_HOME:-$HOME/.local/share}"
if [ "$#" -eq 2 ]; then
    speech_dest="$data_dir/devbrain/recorder-speech"
    mkdir -p "$speech_dest"
    if [ -f "$2/ggml-large-v3-turbo-q5_0.bin" ]; then
        install -m644 "$2/ggml-large-v3-turbo-q5_0.bin" "$speech_dest/ggml-large-v3-turbo-q5_0.bin"
    else
        test -f "$2/libvosk.so"
        test -d "$2/vosk-model-small-pt-0.3"
        cp -R -- "$2/vosk-model-small-pt-0.3" "$speech_dest/"
        install -m644 "$2/libvosk.so" "$speech_dest/libvosk.so"
    fi
fi

app_dir="$data_dir/applications"
binary="$HOME/.local/bin/gravador-reunioes"
install -Dm755 "$1" "$binary"
mkdir -p "$app_dir"
cat > "$app_dir/devbrain-gravador-reunioes.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=DevBrain Recorder
Comment=Grava o microfone e o áudio do computador
Exec="$binary"
Icon=audio-input-microphone
Terminal=false
Categories=AudioVideo;Audio;
DESKTOP
