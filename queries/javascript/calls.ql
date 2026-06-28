/**
 * Extract caller → callee function call edges for JavaScript/TypeScript.
 *
 * @kind table
 * @id sidecar/calls-javascript
 */
import javascript

from Function caller, InvokeExpr call, Function callee
where
  call.getEnclosingFunction() = caller and
  call.getResolvedCallee() = callee
select
  caller.getName() as callerFqn,
  callee.getName() as calleeFqn,
  callee.getName() as calleeName
