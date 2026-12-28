/* Starts the fake of the same name. Agents that open a command on PATH see a
 * binary, as for the real tools, and not a script that explains itself. */
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  char path[4096];
  const char *name = strrchr(argv[0], '/');
  (void)argc;
  snprintf(path, sizeof path, "/home/dev/.local/libexec/%s", name ? name + 1 : argv[0]);
  execv(path, argv);
  perror(argv[0]);
  return 127;
}
