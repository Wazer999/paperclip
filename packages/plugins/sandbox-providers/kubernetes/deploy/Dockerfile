FROM node:24-trixie-slim
ARG EXTRA_PACKAGES=""
RUN mkdir -p /etc/ssl/certs && node -p "require('node:tls').rootCertificates.join('\\n')" > /etc/ssl/certs/ca-certificates.crt
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources && \
    echo 'Acquire::https::CaInfo "/etc/ssl/certs/ca-certificates.crt";' > /etc/apt/apt.conf.d/99ca && \
    apt-get update && apt-get install -y --no-install-recommends sudo tini git curl ca-certificates procps util-linux $EXTRA_PACKAGES && \
    rm -rf /var/lib/apt/lists/* && \
    usermod -d /home/paperclip -m node && \
    echo 'node ALL=(ALL:ALL) NOPASSWD: ALL' >/etc/sudoers.d/node && chmod 0440 /etc/sudoers.d/node
COPY --chmod=0755 apt-state.sh /usr/local/bin/paperclip-apt-state
RUN rm -f /etc/apt/apt.conf.d/docker-clean && \
    ln -s paperclip-apt-state /usr/local/bin/apt && \
    ln -s paperclip-apt-state /usr/local/bin/apt-get && \
    echo 'DPkg::Post-Invoke { "/usr/local/bin/paperclip-apt-state record"; };' >/etc/apt/apt.conf.d/99paperclip-state
ENV HOME=/home/paperclip PATH=/opt/agent-tools/bin:/home/paperclip/.local/bin:${PATH}
WORKDIR /workspace
USER 1000:1000
