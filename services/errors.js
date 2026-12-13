// Errors carry an HTTP-style `status` so Express (and later the MCP layer) can map them.
class ServiceError extends Error {
	constructor(message, status = 500, code = 'ERROR') {
		super(message);
		this.name = this.constructor.name;
		this.status = status;
		this.code = code;
	}
}
class ValidationError extends ServiceError {
	constructor(message, details) { super(message, 400, 'VALIDATION'); this.details = details; }
}
class NotFoundError extends ServiceError {
	constructor(message = 'Record not found') { super(message, 404, 'NOT_FOUND'); }
}
class ConflictError extends ServiceError {
	constructor(message) { super(message, 409, 'CONFLICT'); }
}

module.exports = { ServiceError, ValidationError, NotFoundError, ConflictError };
