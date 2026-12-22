# Caddy como usuário comum (uid 1001), imagem base fixada por digest. /data e /config (certificados) pertencem ao 1001:
# o volume nomeado herda esse dono na primeira criação. As portas 80/443 vêm do sysctl do compose, sem capabilities.
FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
RUN mkdir -p /data/caddy /config/caddy && chown -R 1001:1001 /data /config
USER 1001:1001
