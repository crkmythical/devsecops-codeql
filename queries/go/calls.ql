/**
 * Extract caller → callee function call edges for Go.
 *
 * @kind table
 * @id sidecar/calls-go
 */
import go

from CallExpr call, FuncDef caller, Function callee
where
  caller = call.getEnclosingFunction() and
  callee = call.getTarget()
select
  caller.getName() as callerFqn,
  callee.getQualifiedName() as calleeFqn,
  callee.getName() as calleeName
