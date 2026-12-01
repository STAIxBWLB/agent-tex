% localstyle.bst: a minimal synthetic author-year style for the atex adopt fixture (books only).
ENTRY { author title publisher year } {} {}
FUNCTION {book}
{ newline$
  "\bibitem[" author #1 "{ll}" format.name$ * "(" * year * ")]{" * cite$ * "}" * write$ newline$
  author #1 "{ff~}{ll}" format.name$ ". \emph{" * title * "}. " * publisher * ", " * year * "." * write$ newline$
}
FUNCTION {default.type} { book }
READ
FUNCTION {begin.bib} { "\begin{thebibliography}{9}" write$ newline$ }
EXECUTE {begin.bib}
ITERATE {call.type$}
FUNCTION {end.bib} { newline$ "\end{thebibliography}" write$ newline$ }
EXECUTE {end.bib}
