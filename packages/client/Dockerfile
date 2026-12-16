# Build stage: compile the Go client
ARG GO_VERSION=1.27.1
FROM golang:${GO_VERSION}-bookworm AS builder

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 go build -o /nixstasis ./cmd/nixstasis

# Fetch frpc through the same checksum-verified path used by native releases.
ARG FRP_VERSION=0.68.1
ARG FRP_LINUX_AMD64_SHA256
ARG FRP_LINUX_ARM64_SHA256
ARG TARGETARCH
RUN FRP_VERSION="$FRP_VERSION" \
    FRP_LINUX_AMD64_SHA256="$FRP_LINUX_AMD64_SHA256" \
    FRP_LINUX_ARM64_SHA256="$FRP_LINUX_ARM64_SHA256" \
    OUTPUT_DIR=/tmp/frpc-dist \
    FRP_CACHE_DIR=/tmp/frpc-cache \
    ./build/bin/fetch_frpc.sh "$TARGETARCH" && \
    install -m 0755 "/tmp/frpc-dist/frpc_${TARGETARCH}" /frpc && \
    rm -rf /tmp/frpc-dist /tmp/frpc-cache

# Runtime stage: systemd + sshd + frpc + client
FROM ubuntu:noble-20260410

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update -qq && \
    SYSTEMD_OFFLINE=1 apt-get install -y --no-install-recommends \
      systemd systemd-sysv \
      openssh-server \
      openssl \
      pcp \
      sudo \
      ca-certificates \
      dbus && \
    (cd /var/lib/pcp/pmns && ./Rebuild) && \
    rm -rf /var/lib/apt/lists/* && \
    # Clean up unnecessary systemd units
    rm -f /lib/systemd/system/multi-user.target.wants/* && \
    rm -f /etc/systemd/system/*.wants/* && \
    rm -f /lib/systemd/system/local-fs.target.wants/* && \
    rm -f /lib/systemd/system/sockets.target.wants/*udev* && \
    rm -f /lib/systemd/system/sockets.target.wants/*initctl* && \
    rm -f /lib/systemd/system/basic.target.wants/* && \
    rm -f /lib/systemd/system/anaconda.target.wants/* && \
    # Configure sshd
    mkdir -p /run/sshd && \
    sed -i 's/#PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config && \
    sed -i 's/#PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config && \
    systemctl add-wants multi-user.target systemd-user-sessions.service && \
    systemctl enable ssh

# Install sshd drop-in for the nixstasis-support in-memory SSH authorization path.
COPY build/root-dir/etc/ssh/sshd_config.d/nixstasis-support.conf /etc/ssh/sshd_config.d/nixstasis-support.conf
COPY build/root-dir/etc/ssh/nixstasis-mini-sshd.conf /etc/ssh/nixstasis-mini-sshd.conf
RUN chmod 0644 /etc/ssh/sshd_config.d/nixstasis-support.conf /etc/ssh/nixstasis-mini-sshd.conf

# Install frpc
COPY --from=builder /frpc /usr/libexec/nixstasis/frpc

# Seed container runtime configuration from Compose env before systemd starts.
COPY build/container-entrypoint.sh /usr/libexec/nixstasis/container-entrypoint
RUN chmod 0755 /usr/libexec/nixstasis/container-entrypoint

# Install client binary
COPY --from=builder /nixstasis /usr/bin/nixstasis

# Install systemd units
COPY build/root-dir/lib/systemd/system/ /lib/systemd/system/

# Install default config
COPY build/root-dir/usr/share/nixstasis/ /usr/share/nixstasis/

# Install built-in telemetry scripts and helpers
COPY build/root-dir/usr/libexec/nixstasis/ /usr/libexec/nixstasis/
RUN chmod 0755 /usr/libexec/nixstasis/pcp-metrics.sh && \
    chmod 0755 /usr/libexec/nixstasis/ssh-authorized-keys /usr/libexec/nixstasis/mini-ssh-authorized-keys

# Create service and remote-support users, plus the dedicated
# nixstasis-ssh-authority account that sshd drops privileges to when
# running AuthorizedKeysCommand.
RUN groupadd --system nixstasis && \
    groupadd --system nixstasis-support && \
    groupadd --system nixstasis-ssh && \
    useradd --system --create-home --home-dir /var/lib/nixstasis --shell /usr/sbin/nologin --gid nixstasis nixstasis && \
    useradd --system --create-home --home-dir /var/lib/nixstasis-support --shell /bin/bash --gid nixstasis-support nixstasis-support && \
    useradd --system --no-create-home --home-dir /var/lib/empty --shell /usr/sbin/nologin --gid nixstasis-ssh -G nixstasis-ssh nixstasis-ssh-authority && \
    passwd --lock nixstasis-ssh-authority && \
    usermod --append --groups nixstasis-ssh nixstasis && \
    install -d -m 0750 -o nixstasis -g nixstasis /etc/nixstasis && \
    install -d -m 0750 -o nixstasis -g nixstasis /var/lib/nixstasis/scripts && \
    install -d -m 0750 -o nixstasis -g nixstasis-ssh /run/nixstasis && \
    mkdir -p /var/lib/nixstasis/.ssh /var/lib/nixstasis-support/.ssh /etc/sudoers.d && \
    chown -R nixstasis:nixstasis /var/lib/nixstasis && \
    chown -R nixstasis-support:nixstasis-support /var/lib/nixstasis-support && \
    chmod 750 /var/lib/nixstasis /var/lib/nixstasis-support && \
    chmod 700 /var/lib/nixstasis/.ssh /var/lib/nixstasis-support/.ssh && \
    printf 'nixstasis-support ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/nixstasis-support && \
    chmod 0440 /etc/sudoers.d/nixstasis-support

# Enable client services
RUN systemctl enable nixstasis-registration.service && \
    systemctl enable nixstasis-poll.path && \
    systemctl disable pmcd.service pmlogger.service pmie.service pmproxy.service && \
    systemctl enable nixstasis-pmcd.service && \
    systemctl enable nixstasis-pmlogger.service

VOLUME ["/sys/fs/cgroup"]
STOPSIGNAL SIGRTMIN+3

ENTRYPOINT ["/usr/libexec/nixstasis/container-entrypoint"]
