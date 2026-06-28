/**
 * Extract Spring MVC endpoint contexts: method-level routes + HTTP method + param annotations.
 * Feeds the EndpointContext model for SecuritySpec generation.
 *
 * @kind table
 * @id sidecar/endpoint-context
 */
import java

// Helper: get class-level @RequestMapping path prefix
string classRoutePrefix(RefType c) {
  exists(Annotation a |
    a = c.getAnAnnotation() and
    a.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestMapping") and
    result = a.getValue("value").(StringLiteral).getValue()
  )
  or
  not exists(Annotation a |
    a = c.getAnAnnotation() and
    a.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestMapping")
  ) and
  result = ""
}

// Helper: derive HTTP method from annotation type name
string httpMethodFromAnnotation(Annotation a) {
  a.getType().getName() = "GetMapping" and result = "GET"
  or
  a.getType().getName() = "PostMapping" and result = "POST"
  or
  a.getType().getName() = "PutMapping" and result = "PUT"
  or
  a.getType().getName() = "DeleteMapping" and result = "DELETE"
  or
  a.getType().getName() = "PatchMapping" and result = "PATCH"
  or
  a.getType().getName() = "RequestMapping" and result = "GET"
}

// Helper: get the path value from a mapping annotation
string mappingPath(Annotation a) {
  result = a.getValue("value").(StringLiteral).getValue()
  or
  result = a.getValue("path").(StringLiteral).getValue()
  or
  not exists(a.getValue("value")) and
  not exists(a.getValue("path")) and
  result = ""
}

// Helper: format parameter annotations as semicolon-separated string
string paramAnnotations(Method m) {
  result = concat(string s |
    exists(Parameter p, int i, Annotation pa |
      p = m.getParameter(i) and
      pa = p.getAnAnnotation() and
      (
        pa.getType().hasQualifiedName("org.springframework.web.bind.annotation", "PathVariable") or
        pa.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestParam") or
        pa.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestBody")
      ) and
      s = "@" + pa.getType().getName() + " " + p.getType().getName() + " " + p.getName()
    )
  | s, ";")
  or
  not exists(Parameter p, Annotation pa |
    p = m.getAParameter() and
    pa = p.getAnAnnotation() and
    (
      pa.getType().hasQualifiedName("org.springframework.web.bind.annotation", "PathVariable") or
      pa.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestParam") or
      pa.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestBody")
    )
  ) and
  result = ""
}

from Method m, Annotation methodAnno, RefType c
where
  m.fromSource() and
  methodAnno = m.getAnAnnotation() and
  (
    methodAnno.getType().hasQualifiedName("org.springframework.web.bind.annotation", "GetMapping") or
    methodAnno.getType().hasQualifiedName("org.springframework.web.bind.annotation", "PostMapping") or
    methodAnno.getType().hasQualifiedName("org.springframework.web.bind.annotation", "PutMapping") or
    methodAnno.getType().hasQualifiedName("org.springframework.web.bind.annotation", "DeleteMapping") or
    methodAnno.getType().hasQualifiedName("org.springframework.web.bind.annotation", "PatchMapping") or
    methodAnno.getType().hasQualifiedName("org.springframework.web.bind.annotation", "RequestMapping")
  ) and
  c = m.getDeclaringType()
select
  c.getQualifiedName() as className,
  m.getName() as methodName,
  httpMethodFromAnnotation(methodAnno) as httpMethod,
  classRoutePrefix(c) + mappingPath(methodAnno) as fullRoute,
  paramAnnotations(m) as paramInfo
