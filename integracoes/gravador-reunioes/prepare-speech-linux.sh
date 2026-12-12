#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf 'Uso: %s pasta-de-destino\n' "$0" >&2
    exit 2
fi
if [ "$(uname -m)" != "x86_64" ]; then
    printf 'O pacote de transcrição atual é para Linux x86-64.\n' >&2
    exit 1
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
wheel='vosk-0.3.45-py3-none-manylinux_2_12_x86_64.manylinux2010_x86_64.whl'
model='vosk-model-small-pt-0.3'
curl -fsSL "https://files.pythonhosted.org/packages/fc/ca/83398cfcd557360a3d7b2d732aee1c5f6999f68618d1645f38d53e14c9ff/$wheel" -o "$work/$wheel"
curl -fsSL "https://alphacephei.com/vosk/models/$model.zip" -o "$work/$model.zip"
(
    cd "$work"
    printf '%s  %s\n' \
        25e025093c4399d7278f543568ed8cc5460ac3a4bf48c23673ace1e25d26619f "$wheel" \
        6e1ce909032e1afa7a88e68a3d628ecafff302bdf195befab308826c395e93b7 "$model.zip" |
        sha256sum --check
    unzip -q "$model.zip"
    unzip -qp "$wheel" vosk/libvosk.so > libvosk.so
)
mkdir -p "$1"
cp -R -- "$work/$model" "$work/libvosk.so" "$1/"
