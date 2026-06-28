/**
 * @kind table
 * @id sidecar/calls-rust
 */
import rust

from MethodCallExpr call, Function callee
where
  callee = call.getStaticTarget()
select
  call.getEnclosingCallable().(Function).getName().getText() as callerFqn,
  callee.getName().getText() as calleeFqn,
  callee.getName().getText() as calleeName
