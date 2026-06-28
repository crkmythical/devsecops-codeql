/**
 * Extract caller → callee method call edges (signature-level).
 * Used by analysis-sidecar to produce SidecarCallGraph for gateway.
 *
 * @kind table
 * @id sidecar/calls
 */
import java

from Callable caller, Call call, Callable callee
where call.getCaller() = caller and call.getCallee() = callee
  and caller.fromSource()
select
  caller.getDeclaringType().getQualifiedName() + "." + caller.getName() as callerFqn,
  callee.getDeclaringType().getQualifiedName() + "." + callee.getName() as calleeFqn,
  callee.getSignature() as calleeSig
