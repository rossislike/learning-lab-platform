export class ControlPlaneError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, { code, statusCode }: { code: string; statusCode: number }) {
    super(message);
    this.name = "ControlPlaneError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class UnauthorizedError extends ControlPlaneError {
  constructor(message = "Authentication required") {
    super(message, { code: "UNAUTHORIZED", statusCode: 401 });
  }
}

export class ForbiddenError extends ControlPlaneError {
  constructor(message = "Forbidden") {
    super(message, { code: "FORBIDDEN", statusCode: 403 });
  }
}

export class NotFoundError extends ControlPlaneError {
  constructor(message = "Not found") {
    super(message, { code: "NOT_FOUND", statusCode: 404 });
  }
}

export class ConflictError extends ControlPlaneError {
  constructor(message: string) {
    super(message, { code: "CONFLICT", statusCode: 409 });
  }
}

export class ValidationError extends ControlPlaneError {
  constructor(message: string) {
    super(message, { code: "VALIDATION_ERROR", statusCode: 400 });
  }
}
