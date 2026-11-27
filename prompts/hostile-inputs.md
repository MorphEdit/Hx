Hostile inputs: the issue rarely names them, but real users meet them. Only the groups that match what the change
touches apply: a change with no file input skips the file group, a change with no command line skips that group.
- text or file input: LF, CRLF and lone-CR (`\r` alone) line endings; a missing final newline; a UTF-8 BOM;
  invalid UTF-8; an empty file; a file of only blank or comment lines; a very long line;
- command line: an argument that starts with `-`; `--`; an unknown option; an option missing its value; `-` for stdin;
- output: stdout closed early (`| head -0`, `| head -1`); stdout not a terminal (piped, or redirected to a file);
- numbers and dates: zero, negative, very large, many decimals, an invalid date (`2026-02-30`).
Where the issue is silent, the platform's usual behaviour is right: any of LF, CRLF and lone CR ends a line; a
closed stdout ends the program quietly with exit 0 (no traceback, no error message); a BOM is not part of the
first field. A crash, a hang, a traceback or a non-zero exit on a valid one of these inputs is a defect.
