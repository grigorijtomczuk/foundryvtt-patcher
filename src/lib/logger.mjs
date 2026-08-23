export function createLogger(output = console) {
	return {
		line(message = "") {
			output.log(message);
		},
		status(label, message) {
			output.log(`[${label}]`.padEnd(16) + message);
		},
		reason(message) {
			output.log(`Reason: ${message}`);
		},
	};
}
