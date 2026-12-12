#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Uso: %s pasta-de-destino\n' "$0" >&2
    exit 2
fi
model=ggml-large-v3-turbo-q5_0.bin
mkdir -p "$1"
(
    cd "$1"
    if [ ! -f "$model" ]; then
        curl -fL --retry 2 --continue-at - \
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/98aa99a/$model" -o "$model.part"
        printf '%s  %s\n' 394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2 "$model.part" | sha256sum --check
        mv -- "$model.part" "$model"
    else
        printf '%s  %s\n' 394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2 "$model" | sha256sum --check
    fi
)
