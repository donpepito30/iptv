/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type ErrorKind =
  | 'unknown'
  | 'timeout'
  | 'cors'
  | 'geo'
  | 'offline'
  | 'format'
  | 'dead'
  | 'auth'
  | 'not_media'
  | 'blocked'
  | 'mixed_content'
  | 'tls'
  | 'codec';

export interface ErrorClassification {
  kind: ErrorKind;
  message: string;
  action: string;
  shouldRetryProxy: boolean;
}

/**
 * Watchdog timeout: 5s for manifest, 7s for first fragment (direct), 9s for proxy.
 */
export function watchdogMs(hasProxy = false, isFirstFragment = false): number {
  if (hasProxy) return 9000;
  return isFirstFragment ? 7000 : 5000;
}

export function nextFallback(
  currentIndex: number,
  totalStreams: number,
  maxStreams = 3
): 'next_stream' | 'give_up' {
  if (currentIndex + 1 < totalStreams && currentIndex + 1 < maxStreams) {
    return 'next_stream';
  }
  return 'give_up';
}

/**
 * Fine-grained error classification with Spanish message, suggested action, and proxy advice.
 */
export function classifyErrorDetailed(kind: ErrorKind, detail?: string): ErrorClassification {
  switch (kind) {
    case 'timeout':
      return {
        kind,
        message: 'Tiempo de espera agotado. La señal de origen tarda demasiado o no responde al flujo de datos.',
        action: 'Intente cambiar de fuente o servidor alternativo.',
        shouldRetryProxy: true,
      };

    case 'cors':
      return {
        kind,
        message: 'Señal con restricción de origen cruzado (CORS).',
        action: 'Activando túnel proxy seguro para retransmitir el flujo.',
        shouldRetryProxy: true,
      };

    case 'mixed_content':
      return {
        kind,
        message: 'Señal HTTP no cifrada detectada en entorno seguro HTTPS.',
        action: 'Redirigiendo a través del proxy SSL cifrado.',
        shouldRetryProxy: true,
      };

    case 'geo':
      return {
        kind,
        message: 'Emisión con bloqueo geográfico territorial (HTTP 403 / Restricción de región).',
        action: 'La emisora restringe el acceso fuera de su país de origen.',
        shouldRetryProxy: false,
      };

    case 'offline':
      return {
        kind,
        message: 'Servidor de transmisión fuera del aire o en pausa técnica por mantenimiento (HTTP 502/503).',
        action: 'El canal reanudará su emisión próximamente.',
        shouldRetryProxy: true,
      };

    case 'format':
      return {
        kind,
        message: 'Formato de contenedor o lista de reproducción no soportado.',
        action: 'Probando motor de decodificación alternativo (MPEG-TS / HLS).',
        shouldRetryProxy: true,
      };

    case 'codec':
      return {
        kind,
        message: 'Códec de video o audio no compatible con el hardware del navegador (MSE SourceBuffer).',
        action: 'El dispositivo no decodifica este perfil de alta compresión.',
        shouldRetryProxy: false,
      };

    case 'tls':
      return {
        kind,
        message: 'Error de certificado SSL/TLS del servidor de origen.',
        action: 'El certificado del canal expiró o no es válido.',
        shouldRetryProxy: true,
      };

    case 'dead':
      return {
        kind,
        message: 'Fuente de transmisión caída o enlace caducado (HTTP 404 / 410).',
        action: 'Seleccione otro canal o enlace disponible en la lista.',
        shouldRetryProxy: false,
      };

    case 'auth':
      return {
        kind,
        message: 'La transmisión requiere autenticación o token de acceso con clave privada.',
        action: 'Credenciales de acceso requeridas por el proveedor.',
        shouldRetryProxy: false,
      };

    case 'not_media':
      return {
        kind,
        message: 'La respuesta del servidor no corresponde a un flujo de video o lista válida.',
        action: 'Verifique que la URL de origen esté activa.',
        shouldRetryProxy: true,
      };

    case 'blocked':
      return {
        kind,
        message: 'Transmisión bloqueada por el proveedor o políticas de red.',
        action: 'Pruebe con una fuente alternativa.',
        shouldRetryProxy: false,
      };

    case 'unknown':
    default:
      return {
        kind: 'unknown',
        message: detail || 'No se pudo establecer conexión con la transmisión.',
        action: 'Intentando recuperar conexión automáticamente.',
        shouldRetryProxy: true,
      };
  }
}

export function classifyError(kind: ErrorKind, detail?: string): string {
  return classifyErrorDetailed(kind, detail).message;
}

export function detectErrorKind(error: unknown, streamUrl?: string, isProxy = false): ErrorKind {
  if (
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    streamUrl?.startsWith('http://') &&
    !isProxy
  ) {
    return 'mixed_content';
  }

  if (typeof error === 'object' && error !== null) {
    const err = error as {
      response?: { code?: number; status?: number; text?: string };
      status?: number;
      code?: number;
      type?: string;
      details?: string;
      message?: string;
    };

    const status = err.response?.code || err.response?.status || err.status || err.code;
    if (status === 403 || status === 451) return 'geo';
    if (status === 401) return 'auth';
    if (status === 404 || status === 410) return 'dead';
    if (status === 502 || status === 503) return 'offline';
    if (status === 504) return 'timeout';

    const msg = (err.message || err.details || '').toLowerCase();
    if (msg.includes('cors') || msg.includes('access-control-allow-origin')) {
      return 'cors';
    }
    if (msg.includes('timeout') || msg.includes('timed out')) {
      return 'timeout';
    }
    if (msg.includes('ssl') || msg.includes('tls') || msg.includes('certificate')) {
      return 'tls';
    }
    if (msg.includes('codec') || msg.includes('notsupported') || msg.includes('mediasource')) {
      return 'codec';
    }
    if (msg.includes('format') || msg.includes('manifest') || msg.includes('demux') || msg.includes('parser')) {
      return 'format';
    }
    if (status === 0 || msg.includes('network error') || msg.includes('failed to fetch')) {
      return isProxy ? 'dead' : 'cors';
    }
  }

  return 'unknown';
}
