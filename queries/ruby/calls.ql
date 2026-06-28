/**
 * @kind table
 * @id sidecar/calls-ruby
 */
import codeql.ruby.AST

from MethodCall call, Method caller, Callable callee
where
  caller = call.getEnclosingMethod() and
  callee = call.getATarget()
select
  caller.getName() as callerFqn,
  callee.toString() as calleeFqn,
  callee.toString() as calleeName
