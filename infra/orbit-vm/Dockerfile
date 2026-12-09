# Local image sketch for Orbit VM development. Production uses a KVM/Firecracker
# guest, never a shared container; this Dockerfile exists to test package and
# systemd layout without making cloud calls.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git jq python3 python3-pip python3-venv nodejs npm \
    chromium xvfb sqlite3 ripgrep fd-find build-essential procps \
  && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1000 -s /bin/bash orbit \
  && mkdir -p /workspace /etc/orbit /opt/orbit \
  && chown -R orbit:orbit /workspace /opt/orbit

# Copy a linux/amd64 or linux/arm64 orbitd built with CGO_ENABLED=0.
COPY orbitd /opt/orbit/orbitd
RUN chmod 0755 /opt/orbit/orbitd && ln -s /opt/orbit/orbitd /usr/local/bin/orbitd
COPY orbitd.service /etc/systemd/system/orbitd.service

USER orbit
WORKDIR /workspace
VOLUME ["/workspace"]
EXPOSE 8787

# Containers do not run systemd in this dev sketch. Production cloud-init uses
# orbitd.service; locally the same binary protocol is available with --dev.
CMD ["/usr/local/bin/orbitd", "--dev", "--listen", ":8787", "--fake-llm"]
