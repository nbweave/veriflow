// Shared producer so the API's synthetic end-to-end proof composition exercises
// the same browser-response custody code used by the worker, without importing
// the worker application or fabricating an opaque successful-proof digest.
export { observeAccountProofResource, accountLoginProofReference } from "@veriflow/shared";
