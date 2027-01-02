# Poseform on a server of its own, see "Удалённый сервер" in README.md.
FROM node:26-bookworm-slim

# python3 builds clips and packages, the X and GL libraries are for Blender, tini cleans up after Chromium.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils tini python3 fonts-dejavu-core \
      libx11-6 libxrender1 libxfixes3 libxi6 libxkbcommon0 libsm6 libgl1 libegl1 \
  && rm -rf /var/lib/apt/lists/*

# 4.5 LTS is the last Blender that reads .dae. Without .blend: --build-arg BLENDER_VERSION=
ARG BLENDER_VERSION=4.5.18
ARG BLENDER_SHA256=1109ac2261edee8d1074283ddefc6f150a7590e1d6c73ac00144ce64cc81ffad
RUN if [ -n "$BLENDER_VERSION" ]; then \
      curl -fsSL -o /tmp/blender.tar.xz "https://download.blender.org/release/Blender${BLENDER_VERSION%.*}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
      && echo "$BLENDER_SHA256  /tmp/blender.tar.xz" | sha256sum -c - \
      && mkdir /opt/blender && tar -xJf /tmp/blender.tar.xz -C /opt/blender --strip-components=1 \
      && rm /tmp/blender.tar.xz; \
    fi
ENV BLENDER=/opt/blender/blender

WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npx playwright install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/* /root/.npm
COPY . .

# Poses, versions, files and the key of the links. Mount a volume here, or they are lost with the container.
ENV POSEFORM_REMOTE=1 POSEFORM_DATA=/data
EXPOSE 3847
ENTRYPOINT ["tini", "--"]
# Platforms give the port in PORT. POSEFORM_MCP_TOKEN has to be set.
CMD ["sh", "-c", "exec node src/server.ts --http 0.0.0.0:${PORT:-3847}"]
