/**
 * Extract Spring MVC controller route paths (class-level @RequestMapping).
 * Used to determine API exposure (inner/public) for severity adjustment.
 *
 * @kind table
 * @id sidecar/spring-routes
 */
import java

from Class c, Annotation a, string path
where
  a = c.getAnAnnotation() and
  a.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestMapping") and
  path = a.getValue("value").(StringLiteral).getValue()
select
  c.getQualifiedName() as className,
  path as routePath
