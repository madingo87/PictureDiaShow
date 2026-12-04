#!/bin/bash
docker build -t picturediashow:local .
docker compose up -d --no-build --pull never --wait