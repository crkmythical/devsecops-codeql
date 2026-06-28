/**
 * @kind table
 * @id sidecar/calls-csharp
 */
import csharp

from MethodCall call, Callable caller, Callable callee
where
  caller = call.getEnclosingCallable() and
  callee = call.getTarget()
select
  caller.getDeclaringType().getName() + "." + caller.getName() as callerFqn,
  callee.getDeclaringType().getName() + "." + callee.getName() as calleeFqn,
  callee.getName() as calleeName
