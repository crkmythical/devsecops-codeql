/**
 * @kind table
 * @id sidecar/calls-cpp
 */
import cpp

from FunctionCall call, Function caller, Function callee
where
  caller = call.getEnclosingFunction() and
  callee = call.getTarget()
select
  caller.getQualifiedName() as callerFqn,
  callee.getQualifiedName() as calleeFqn,
  callee.getName() as calleeName
