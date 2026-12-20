#!/usr/bin/env bash
set -euo pipefail

docker build -t "${IMAGE_TAG:-codevalanche-studio:local}" .
