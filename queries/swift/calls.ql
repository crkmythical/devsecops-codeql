/**
 * @kind table
 * @id sidecar/calls-swift
 */
import swift

from CallExpr call, Function caller, Function callee
where
  caller = call.getEnclosingFunction() and
  callee = call.getStaticTarget()
select
  caller.getName() as callerFqn,
  callee.getName() as calleeFqn,
  callee.getName() as calleeName
