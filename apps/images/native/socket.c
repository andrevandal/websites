#include <sys/socket.h>
#include <sys/time.h>
#include <stdint.h>

int img_socket_timeout(int fd, uint32_t ms) {
  struct timeval t = {.tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000};
  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &t, sizeof t) != 0) return -1;
  t.tv_sec = 30;
  t.tv_usec = 0;
  return setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &t, sizeof t);
}
