/**
 * Extract caller → callee function call edges for Python.
 * Uses the internal DataFlowDispatch resolveCall predicate.
 *
 * @kind table
 * @id sidecar/calls-python
 */
import python
import semmle.python.dataflow.new.internal.DataFlowDispatch

from CallNode call, Function caller, Function callee
where
  call.getScope() = caller and
  resolveCall(call, callee, _)
select
  caller.getQualifiedName() as callerFqn,
  callee.getQualifiedName() as calleeFqn,
  callee.getName() as calleeName
