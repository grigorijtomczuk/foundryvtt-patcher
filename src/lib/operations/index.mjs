import { applyReplaceFile, prepareReplaceFile } from "./replace-file.mjs";
import { applyReplaceText, prepareReplaceText } from "./replace-text.mjs";

export const operationHandlers = {
  replaceFile: { prepare: prepareReplaceFile, apply: applyReplaceFile },
  replaceText: { prepare: prepareReplaceText, apply: applyReplaceText },
};

export async function prepareOperation(operation, context) {
  return operationHandlers[operation.type].prepare(operation, context);
}

export async function applyOperation(prepared) {
  return operationHandlers[prepared.operation.type].apply(prepared);
}
