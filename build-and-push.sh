#!/bin/bash

if [ -z $1 ]; then
    echo "No Tag parameter"
    echo "  Usage: $(basename "$0") <TAG>"
    exit 1
fi

TAG=$1
REGISTRY=ghcr.io/madingo87
IMAGE=${REGISTRY}/remote-slide-show:${TAG}

docker build -f Dockerfile -t $IMAGE .
docker push $IMAGE
