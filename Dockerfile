# Build stage
FROM rust:bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY static ./static
RUN cargo build --release

# Runtime stage. The OpenCode/dsh CLIs are external programs: mount them (and
# your ~/.dsh / ~/.local/share/opencode) into the container if you want the
# hub to drive them.
FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/unifia /usr/local/bin/unifia
ENV UNIFIA_HOST=0.0.0.0 \
    UNIFIA_PORT=8080
EXPOSE 8080
ENTRYPOINT ["unifia"]
