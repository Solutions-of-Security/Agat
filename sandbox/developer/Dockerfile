FROM python:3.13-slim@sha256:7ce4b6dfe35e55397b7cda544f8a13f191b7ae28dc5aad71fe664dbc9bc2623f
WORKDIR /opt/agat
COPY --chmod=0555 stdio_bridge.py /opt/agat/stdio-bridge
COPY --chmod=0444 workspace.py workspace.json /opt/agat/
USER 65532:65532
ENTRYPOINT ["/opt/agat/stdio-bridge", "2025-11-25", "/usr/local/bin/python", "-I", "-B", "/opt/agat/workspace.py"]
