#!/usr/bin/env bash
# Stop PR Buddy (state and settings stay in ./data).
cd "$(dirname "$0")" && docker compose down
