import { formatChildResponse, invokeChildTool } from '../runtime/adapter-channel.mjs';
import { fail, fields, RuntimeError } from '../runtime/contracts.mjs';

export default function registerPiCommunication(pi) {
  const { AW_SUBAGENT_PI_BRIDGE: bindingFile, AW_SUBAGENT_PI_SEND_TOOL: sendTool,
    AW_SUBAGENT_PI_RECEIVE_TOOL: receiveTool } = process.env;
  delete process.env.AW_SUBAGENT_PI_BRIDGE;
  delete process.env.AW_SUBAGENT_PI_SEND_TOOL;
  delete process.env.AW_SUBAGENT_PI_RECEIVE_TOOL;
  if (!bindingFile || !sendTool || !receiveTool) fail('bridgeInvalid', 'Pi needs a private parent channel.');

  function register(name, operation, description, schema) {
    pi.registerTool({
      name, label: name, description,
      parameters: { type: 'object', additionalProperties: false, ...schema },
      async execute(_id, params, signal) {
        let text;
        try {
          if (!fields(params, Object.keys(schema.properties))) fail('invalidArguments', 'Use only the declared tool arguments.');
          const response = await invokeChildTool({ bindingFile, operation, text: params.text, timeoutMs: params.timeoutMs, signal });
          text = formatChildResponse(operation, response);
        } catch (error) {
          text = formatChildResponse(operation, { outcome: 'error', code: error instanceof RuntimeError ? error.code : 'childToolFailed',
            message: error instanceof RuntimeError ? error.message : 'The parent channel operation failed.' });
        }
        return { content: [{ type: 'text', text }], details: {} };
      },
    });
  }
  register(sendTool, 'send', 'Contact the parent only for a blocker or a decision needed to proceed. A receipt confirms channel entry only.', {
    required: ['text'], properties: { text: { type: 'string', minLength: 1, description: 'At most 24576 UTF-8 bytes.' } },
  });
  register(receiveTool, 'receive', 'Wait for one parent input, timeout or closure. Already delivered inputs are not replayed.', {
    properties: { timeoutMs: { type: 'integer', minimum: 0, maximum: 1800000, default: 600000 } },
  });
}
