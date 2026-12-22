/**
 * 统一 API 错误。对齐设计文档 09 篇 §2 错误响应格式：
 * `{ code, message, details? }`，其中 code 为业务错误码（如 AUTH_*、
 * VALIDATION_*、TASK_INVALID_TRANSITION 等），HTTP 状态码见 09 篇 §2.1。
 */
export class ApiError extends Error {
  /** HTTP 状态码；网络层失败时为 0。 */
  status: number;
  /** 业务错误码，如 "AUTH_TOKEN_EXPIRED"。 */
  code: string;
  /** 附加错误细节（可选）。 */
  details?: unknown;

  constructor(
    status: number,
    body: { code: string; message: string; details?: unknown }
  ) {
    super(body.message);
    this.name = "ApiError";
    this.status = status;
    this.code = body.code;
    this.details = body.details;
  }
}

/** 类型守卫：判断未知对象是否为 ApiError。 */
export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

/**
 * 读取用户可读的错误文案。
 * HTTP/业务错误（status > 0）优先使用服务端 message；网络层失败（status = 0，
 * 如浏览器 Failed to fetch）使用调用方提供的中文兜底文案，避免直接暴露英文技术报错。
 */
export function readableErrorMessage(err: unknown, fallback: string): string {
  return isApiError(err) && err.status > 0 && err.message ? err.message : fallback;
}