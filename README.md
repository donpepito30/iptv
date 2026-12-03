# IPTV Player & Stream Relay

Aplicación web profesional de reproductor IPTV (React + Vite + Express en Cloud Run) con optimización de streaming HLS, sondeo de salud en segundo plano, reconexión automática y seguridad avanzada en el borde.

## Seguridad del Proxy

El servicio de proxy (`/api/stream-proxy`, `/api/probe`, `/api/image-proxy`) incorpora capas robustas de seguridad:
- **Protección Anti-SSRF Real:** Validación de DNS y bloqueo estricto de direcciones IP privadas, de bucle local (`127.0.0.1`), rangos locales (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` metadata de nube) y direcciones IPv6 reservadas o mapeadas. Seguimiento manual de redirecciones con revalidación en cada salto.
- **URLs Hijas Firmadas (Anti Open-Relay):** Las URLs hijas en listas M3U8 (segmentos, claves AES, sub-manifiestos) se firman criptográficamente mediante HMAC-SHA256 (`PROXY_SECRET`) con caducidad de 6 horas.
- **Rate Limiting y Concurrencia:** Limitador por tokens en memoria e interbloqueo de conexiones simultáneas por dirección IP.
- **CORS Estricto:** Control estricto de orígenes autorizados según `APP_URL` y `ALLOWED_ORIGINS`.
