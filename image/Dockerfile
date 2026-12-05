# Build toolbox for the guest image: erofs-utils with zstd (Alpine's own build
# has no zstd, and the unkernel release image is zstd-compressed) plus apk, so
# an x86 host can unpack the stock image, install aarch64 packages into it and
# pack it again. Used by scripts/build-image.mjs; nothing here ships.
FROM alpine:3.22
ARG EROFS_UTILS_TAG=v1.8.10
RUN apk add --no-cache build-base autoconf automake libtool pkgconf git \
      lz4-dev zstd-dev util-linux-dev zlib-dev \
 && git clone --depth 1 --branch ${EROFS_UTILS_TAG} \
      https://git.kernel.org/pub/scm/linux/kernel/git/xiang/erofs-utils.git /src \
 && cd /src && ./autogen.sh \
 && ./configure --enable-lz4 --with-libzstd --disable-fuse --prefix=/usr \
 && make -j"$(nproc)" && make install \
 && cd / && rm -rf /src \
 && apk del build-base autoconf automake libtool git \
 && apk add --no-cache lz4-libs zstd-libs util-linux-misc libuuid zlib
COPY bake.sh /bake.sh
ENTRYPOINT ["/bin/sh", "/bake.sh"]
