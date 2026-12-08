// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kwnode: run Node.js programs on the host's JS engine (static aarch64 musl),
 * proxying POSIX filesystem, stdio, and process operations back into the guest
 * Linux kernel over AF_VSOCK (CID 2, port 1022).
 *
 * When the host is not serving port 1022, or sends OP_FALLBACK (unsupported
 * flags, native .node addons, etc.), kwnode transparently execs the real
 * emulated node binary with the original argv, environment, cwd and fds.
 *
 * Protocol (version 1): frames both ways, u32 op, u32 payload length, then
 * payload; little-endian. Strings are u32 length + UTF-8 bytes (no NUL).
 *
 *   guest -> host  1 START     u32 version (1), u32 pid, u32 ppid, u32 uid,
 *                              u32 gid, u32 umask, u32 ttys (bits 0..2),
 *                              u16 rows, u16 cols, u64 realtime_ns,
 *                              u64 monotonic_ns, string cwd, string execPath,
 *                              u32 argc, argc x string, u32 envc, envc x string
 *                  2 REPLY     i32 errno (Linux, 0 = ok), then request result
 *   host -> guest  3 EXIT      u32 status, optional stderr message bytes
 *                  4 FALLBACK  optional reason bytes; exec real emulated node
 *                  16..        requests, one at a time, answered by REPLY
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define KWNODE_PORT		1022
#define KWNODE_VERSION		1
#define HDR			8
#define MAX_FRAME		(64u << 20)
#define MIN_INTERNAL_FD		512

#define OP_START		1
#define OP_REPLY		2
#define OP_EXIT			3
#define OP_FALLBACK		4

#define R_READ			16
#define R_WRITE			17
#define R_OPEN			18
#define R_CLOSE			19
#define R_PREAD			20
#define R_PWRITE		21
#define R_STAT			22
#define R_FSTAT			23
#define R_REALPATH		24
#define R_READLINK		25
#define R_READDIR		26
#define R_MKDIR			27
#define R_UNLINK		28
#define R_RMDIR			29
#define R_RENAME		30
#define R_SYMLINK		31
#define R_CHMOD			32
#define R_FTRUNCATE		33
#define R_ACCESS		34
#define R_CHDIR			35
#define R_UTIMES		36
#define R_FCHMOD		37
#define R_LINK			38
#define R_READFILE		40
#define R_WRITEFILE		41
#define R_RESOLVE_BATCH		42
#define R_SPAWN_SYNC		43
#define R_RM_RF			44

/* asm-generic open flags crossing the wire */
#define W_O_WRONLY		0x1u
#define W_O_RDWR		0x2u
#define W_O_CREAT		0x40u
#define W_O_EXCL		0x80u
#define W_O_TRUNC		0x200u
#define W_O_APPEND		0x400u
#define W_O_NONBLOCK		0x800u
#define W_O_DSYNC		0x1000u
#define W_O_SYNC		0x101000u
#define W_O_DIRECTORY		0x10000u
#define W_O_NOFOLLOW		0x20000u

static int sock = -1;
static int orig_argc;
static char **orig_argv;

struct buf {
	unsigned char *p;
	size_t len;
	size_t cap;
};

static struct buf rx;
static struct buf out;

static void __attribute__((noreturn)) die(int code, const char *fmt, ...)
{
	va_list ap;

	fprintf(stderr, "kwnode: ");
	va_start(ap, fmt);
	vfprintf(stderr, fmt, ap);
	va_end(ap);
	fputc('\n', stderr);
	_exit(code);
}

static void buf_reserve(struct buf *b, size_t need)
{
	size_t cap;
	unsigned char *np;

	if (need <= b->cap)
		return;
	cap = b->cap ? b->cap : 65536;
	while (cap < need)
		cap *= 2;
	np = realloc(b->p, cap);
	if (!np)
		die(126, "out of memory");
	b->p = np;
	b->cap = cap;
}

static uint32_t get32(const unsigned char *p)
{
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
	       ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint64_t get64(const unsigned char *p)
{
	return (uint64_t)get32(p) | ((uint64_t)get32(p + 4) << 32);
}

static void put16(unsigned char *p, uint16_t v)
{
	p[0] = (unsigned char)v;
	p[1] = (unsigned char)(v >> 8);
}

static void put32(unsigned char *p, uint32_t v)
{
	p[0] = (unsigned char)v;
	p[1] = (unsigned char)(v >> 8);
	p[2] = (unsigned char)(v >> 16);
	p[3] = (unsigned char)(v >> 24);
}

static void put64(unsigned char *p, uint64_t v)
{
	put32(p, (uint32_t)v);
	put32(p + 4, (uint32_t)(v >> 32));
}

static void out_reset(uint32_t op)
{
	buf_reserve(&out, HDR);
	put32(out.p, op);
	out.len = HDR;
}

static void out_u8(uint8_t v)
{
	buf_reserve(&out, out.len + 1);
	out.p[out.len++] = v;
}

static void out_u16(uint16_t v)
{
	buf_reserve(&out, out.len + 2);
	put16(out.p + out.len, v);
	out.len += 2;
}

static void out_u32(uint32_t v)
{
	buf_reserve(&out, out.len + 4);
	put32(out.p + out.len, v);
	out.len += 4;
}

static void out_i32(int32_t v)
{
	out_u32((uint32_t)v);
}

static void out_u64(uint64_t v)
{
	buf_reserve(&out, out.len + 8);
	put64(out.p + out.len, v);
	out.len += 8;
}

static void out_bytes(const void *p, size_t len)
{
	if (!len)
		return;
	buf_reserve(&out, out.len + len);
	memcpy(out.p + out.len, p, len);
	out.len += len;
}

static void out_str(const char *s, size_t len)
{
	out_u32((uint32_t)len);
	out_bytes(s, len);
}

static void out_cstr(const char *s)
{
	out_str(s, strlen(s));
}

static int send_all(int fd, const unsigned char *p, size_t len)
{
	while (len) {
		ssize_t n = send(fd, p, len, MSG_NOSIGNAL);

		if (n > 0) {
			p += n;
			len -= (size_t)n;
		} else if (n < 0 && errno == EINTR) {
			continue;
		} else if (n < 0 && errno == EAGAIN) {
			struct pollfd pf = { .fd = fd, .events = POLLOUT };

			poll(&pf, 1, -1);
		} else {
			return -1;
		}
	}
	return 0;
}

static void out_send(void)
{
	put32(out.p + 4, (uint32_t)(out.len - HDR));
	if (send_all(sock, out.p, out.len) < 0)
		_exit(126);
}

static int recv_exact(int fd, unsigned char *p, size_t len)
{
	while (len) {
		ssize_t n = recv(fd, p, len, 0);

		if (n > 0) {
			p += n;
			len -= (size_t)n;
		} else if (n < 0 && errno == EINTR) {
			continue;
		} else {
			return -1;
		}
	}
	return 0;
}

static uint64_t clock_ns(clockid_t id)
{
	struct timespec ts = { 0, 0 };

	clock_gettime(id, &ts);
	return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static uint64_t ts_ns(const struct timespec *ts)
{
	return (uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec;
}

static void write_all_fd(int fd, const unsigned char *p, size_t len)
{
	while (len) {
		ssize_t n = write(fd, p, len);

		if (n > 0) {
			p += n;
			len -= (size_t)n;
		} else if (n < 0 && errno == EINTR) {
			continue;
		} else {
			return;
		}
	}
}

/* Find the real emulated node binary and execv() it transparently. */
static void __attribute__((noreturn)) fallback_exec(void)
{
	struct stat self_st;
	int have_self = (stat("/proc/self/exe", &self_st) == 0);
	const char *real_env = getenv("KWNODE_REAL_NODE");

	if (sock >= 0) {
		close(sock);
		sock = -1;
	}
	/* Prevent recursive re-entry through /usr/lib/kw/shim or wrapper scripts. */
	setenv("KWNODE_DISABLE", "1", 1);
	if (real_env && *real_env && access(real_env, X_OK) == 0) {
		execv(real_env, orig_argv);
	}
	const char *path = getenv("PATH");

	if (path) {
		char *copy = strdup(path);
		char *save = NULL;

		for (char *dir = strtok_r(copy, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
			char cand[PATH_MAX];
			struct stat st;

			if (!*dir)
				dir = ".";
			if (snprintf(cand, sizeof(cand), "%s/node", dir) >= (int)sizeof(cand))
				continue;
			if (access(cand, X_OK) != 0)
				continue;
			if (have_self && stat(cand, &st) == 0 &&
			    st.st_dev == self_st.st_dev && st.st_ino == self_st.st_ino)
				continue;
			execv(cand, orig_argv);
		}
		free(copy);
	}
	if (access("/usr/lib/kw/bin/node", X_OK) == 0)
		execv("/usr/lib/kw/bin/node", orig_argv);
	die(127, "host node runtime unavailable and no fallback node binary found");
}

static int map_open_flags(uint32_t wf)
{
	int f = 0;

	if ((wf & 3u) == W_O_WRONLY)
		f |= O_WRONLY;
	else if ((wf & 3u) == W_O_RDWR)
		f |= O_RDWR;
	else
		f |= O_RDONLY;
	if (wf & W_O_CREAT) f |= O_CREAT;
	if (wf & W_O_EXCL) f |= O_EXCL;
	if (wf & W_O_TRUNC) f |= O_TRUNC;
	if (wf & W_O_APPEND) f |= O_APPEND;
	if (wf & W_O_NONBLOCK) f |= O_NONBLOCK;
	if (wf & W_O_DSYNC) f |= O_DSYNC;
	if (wf & W_O_SYNC) f |= O_SYNC;
	if (wf & W_O_DIRECTORY) f |= O_DIRECTORY;
	if (wf & W_O_NOFOLLOW) f |= O_NOFOLLOW;
	return f | O_CLOEXEC;
}

struct reader {
	const unsigned char *p;
	size_t len;
	size_t off;
};

static int r_u32(struct reader *r, uint32_t *v)
{
	if (r->len - r->off < 4)
		return -1;
	*v = get32(r->p + r->off);
	r->off += 4;
	return 0;
}

static int r_i32(struct reader *r, int32_t *v)
{
	uint32_t u;

	if (r_u32(r, &u) < 0)
		return -1;
	*v = (int32_t)u;
	return 0;
}

static int r_u64(struct reader *r, uint64_t *v)
{
	if (r->len - r->off < 8)
		return -1;
	*v = get64(r->p + r->off);
	r->off += 8;
	return 0;
}

/* Copy a length-prefixed string into a NUL-terminated buffer. */
static char *r_cstr(struct reader *r, char *stack_buf, size_t stack_cap)
{
	uint32_t n;
	char *s;

	if (r_u32(r, &n) < 0 || r->len - r->off < n)
		return NULL;
	if (n + 1 <= stack_cap) {
		s = stack_buf;
	} else {
		s = malloc((size_t)n + 1);
		if (!s)
			die(126, "out of memory");
	}
	memcpy(s, r->p + r->off, n);
	s[n] = '\0';
	r->off += n;
	return s;
}

static void reply_err(int err)
{
	out_reset(OP_REPLY);
	out_i32(err);
	out_send();
}

static void out_stat(const struct stat *st)
{
	out_u64((uint64_t)st->st_dev);
	out_u64((uint64_t)st->st_ino);
	out_u64((uint64_t)st->st_nlink);
	out_u64((uint64_t)st->st_size);
	out_u64(ts_ns(&st->st_atim));
	out_u64(ts_ns(&st->st_mtim));
	out_u64(ts_ns(&st->st_ctim));
	out_u64((uint64_t)st->st_blocks);
	out_u32((uint32_t)st->st_mode);
	out_u32((uint32_t)st->st_uid);
	out_u32((uint32_t)st->st_gid);
	out_u32((uint32_t)st->st_blksize);
	out_u32((uint32_t)st->st_rdev);
}

static int mkdir_p(const char *path, mode_t mode)
{
	char tmp[PATH_MAX];
	size_t len = strlen(path);

	if (!len || len >= sizeof(tmp)) {
		errno = ENAMETOOLONG;
		return -1;
	}
	memcpy(tmp, path, len + 1);
	for (char *p = tmp + 1; *p; p++) {
		if (*p == '/') {
			*p = '\0';
			if (mkdir(tmp, mode) < 0 && errno != EEXIST)
				return -1;
			*p = '/';
		}
	}
	if (mkdir(tmp, mode) < 0 && errno != EEXIST)
		return -1;
	return 0;
}

static int read_entire_fd(int fd, size_t hint_size)
{
	size_t start_len = out.len;
	size_t cap_add = hint_size ? hint_size + 1 : 16384;

	if (cap_add > MAX_FRAME - 64) {
		errno = EFBIG;
		return -1;
	}
	buf_reserve(&out, start_len + cap_add);
	for (;;) {
		if (out.len == out.cap) {
			if (out.len - start_len >= MAX_FRAME - 64) {
				errno = EFBIG;
				return -1;
			}
			buf_reserve(&out, out.cap * 2);
		}
		ssize_t n = read(fd, out.p + out.len, out.cap - out.len);

		if (n > 0) {
			out.len += (size_t)n;
		} else if (n == 0) {
			return 0;
		} else if (errno == EINTR) {
			continue;
		} else {
			return -1;
		}
	}
}

static void handle_readfile(const char *path)
{
	struct stat st;
	int fd = open(path, O_RDONLY | O_CLOEXEC);

	if (fd < 0) {
		reply_err(errno);
		return;
	}
	if (fstat(fd, &st) < 0) {
		int e = errno;

		close(fd);
		reply_err(e);
		return;
	}
	if (S_ISDIR(st.st_mode)) {
		close(fd);
		reply_err(EISDIR);
		return;
	}
	out_reset(OP_REPLY);
	out_i32(0);
	if (read_entire_fd(fd, S_ISREG(st.st_mode) ? (size_t)st.st_size : 0) < 0) {
		int e = errno;

		close(fd);
		reply_err(e);
		return;
	}
	close(fd);
	out_send();
}

static void handle_resolve_batch(struct reader *r)
{
	uint32_t flags, count;

	if (r_u32(r, &flags) < 0 || r_u32(r, &count) < 0) {
		reply_err(EINVAL);
		return;
	}
	int found = -1;
	char resolved[PATH_MAX];
	char chosen[PATH_MAX];
	size_t chosen_size = 0;

	resolved[0] = '\0';
	chosen[0] = '\0';
	for (uint32_t i = 0; i < count; i++) {
		char sbuf[1024];
		char *cand = r_cstr(r, sbuf, sizeof(sbuf));

		if (!cand) {
			reply_err(EINVAL);
			return;
		}
		if (found < 0) {
			struct stat st;

			if (stat(cand, &st) == 0 && S_ISREG(st.st_mode)) {
				found = (int)i;
				chosen_size = (size_t)st.st_size;
				if (!realpath(cand, resolved)) {
					strncpy(resolved, cand, sizeof(resolved) - 1);
					resolved[sizeof(resolved) - 1] = '\0';
				}
				strncpy(chosen, cand, sizeof(chosen) - 1);
				chosen[sizeof(chosen) - 1] = '\0';
			}
		}
		if (cand != sbuf)
			free(cand);
	}
	out_reset(OP_REPLY);
	out_i32(0);
	out_i32(found);
	if (found >= 0) {
		out_cstr(resolved);
		if (flags & 1u) {
			int fd = open(chosen, O_RDONLY | O_CLOEXEC);

			if (fd < 0) {
				reply_err(errno);
				return;
			}
			size_t len_pos = out.len;

			out_u32(0);
			size_t data_start = out.len;

			if (read_entire_fd(fd, chosen_size) < 0) {
				int e = errno;

				close(fd);
				reply_err(e);
				return;
			}
			close(fd);
			put32(out.p + len_pos, (uint32_t)(out.len - data_start));
		}
	}
	out_send();
}

static void handle_spawn_sync(struct reader *r)
{
	char cwd_buf[1024];
	char *cwd = r_cstr(r, cwd_buf, sizeof(cwd_buf));
	uint32_t argc, envc, stdin_len;

	if (!cwd || r_u32(r, &argc) < 0 || argc == 0 || argc > 4096) {
		if (cwd && cwd != cwd_buf)
			free(cwd);
		reply_err(EINVAL);
		return;
	}
	char **argv = calloc((size_t)argc + 1, sizeof(char *));

	for (uint32_t i = 0; i < argc; i++) {
		char *a = r_cstr(r, NULL, 0);

		if (!a) {
			for (uint32_t j = 0; j < i; j++) free(argv[j]);
			free(argv);
			if (cwd != cwd_buf) free(cwd);
			reply_err(EINVAL);
			return;
		}
		argv[i] = a;
	}
	if (r_u32(r, &envc) < 0 || envc > 8192) {
		for (uint32_t j = 0; j < argc; j++) free(argv[j]);
		free(argv);
		if (cwd != cwd_buf) free(cwd);
		reply_err(EINVAL);
		return;
	}
	char **envp = NULL;

	if (envc > 0) {
		envp = calloc((size_t)envc + 1, sizeof(char *));
		for (uint32_t i = 0; i < envc; i++) {
			char *e = r_cstr(r, NULL, 0);

			if (!e) {
				for (uint32_t j = 0; j < i; j++) free(envp[j]);
				free(envp);
				for (uint32_t j = 0; j < argc; j++) free(argv[j]);
				free(argv);
				if (cwd != cwd_buf) free(cwd);
				reply_err(EINVAL);
				return;
			}
			envp[i] = e;
		}
	}
	if (r_u32(r, &stdin_len) < 0 || r->len - r->off < stdin_len) {
		if (envp) { for (uint32_t j = 0; j < envc; j++) free(envp[j]); free(envp); }
		for (uint32_t j = 0; j < argc; j++) free(argv[j]);
		free(argv);
		if (cwd != cwd_buf) free(cwd);
		reply_err(EINVAL);
		return;
	}
	const unsigned char *stdin_data = r->p + r->off;
	int in_p[2], out_p[2], err_p[2];

	if (pipe2(in_p, O_CLOEXEC) < 0 || pipe2(out_p, O_CLOEXEC) < 0 || pipe2(err_p, O_CLOEXEC) < 0) {
		int e = errno;

		if (envp) { for (uint32_t j = 0; j < envc; j++) free(envp[j]); free(envp); }
		for (uint32_t j = 0; j < argc; j++) free(argv[j]);
		free(argv);
		if (cwd != cwd_buf) free(cwd);
		reply_err(e);
		return;
	}
	pid_t pid = fork();

	if (pid < 0) {
		int e = errno;

		close(in_p[0]); close(in_p[1]);
		close(out_p[0]); close(out_p[1]);
		close(err_p[0]); close(err_p[1]);
		if (envp) { for (uint32_t j = 0; j < envc; j++) free(envp[j]); free(envp); }
		for (uint32_t j = 0; j < argc; j++) free(argv[j]);
		free(argv);
		if (cwd != cwd_buf) free(cwd);
		reply_err(e);
		return;
	}
	if (pid == 0) {
		dup2(in_p[0], 0);
		dup2(out_p[1], 1);
		dup2(err_p[1], 2);
		if (*cwd)
			(void)chdir(cwd);
		if (envp)
			execvpe(argv[0], argv, envp);
		else
			execvp(argv[0], argv);
		_exit(errno == ENOENT ? 127 : 126);
	}
	close(in_p[0]);
	close(out_p[1]);
	close(err_p[1]);
	if (stdin_len)
		write_all_fd(in_p[1], stdin_data, stdin_len);
	close(in_p[1]);

	struct buf ob = { 0 }, eb = { 0 };
	int open_cnt = 2;
	int fds[2] = { out_p[0], err_p[0] };
	struct buf *bufs[2] = { &ob, &eb };

	while (open_cnt > 0) {
		struct pollfd pf[2];

		for (int i = 0; i < 2; i++) {
			pf[i].fd = fds[i];
			pf[i].events = fds[i] >= 0 ? POLLIN : 0;
			pf[i].revents = 0;
		}
		if (poll(pf, 2, -1) < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		for (int i = 0; i < 2; i++) {
			if (fds[i] >= 0 && (pf[i].revents & (POLLIN | POLLHUP | POLLERR))) {
				buf_reserve(bufs[i], bufs[i]->len + 16384);
				ssize_t n = read(fds[i], bufs[i]->p + bufs[i]->len, bufs[i]->cap - bufs[i]->len);

				if (n > 0) {
					bufs[i]->len += (size_t)n;
				} else if (n == 0 || errno != EINTR) {
					close(fds[i]);
					fds[i] = -1;
					open_cnt--;
				}
			}
		}
	}
	int status = 0;

	while (waitpid(pid, &status, 0) < 0 && errno == EINTR)
		;
	int exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
	int term_sig = WIFSIGNALED(status) ? WTERMSIG(status) : 0;

	out_reset(OP_REPLY);
	out_i32(0);
	out_i32(exit_code);
	out_i32(term_sig);
	out_u32((uint32_t)ob.len);
	out_bytes(ob.p, ob.len);
	out_u32((uint32_t)eb.len);
	out_bytes(eb.p, eb.len);
	out_send();

	free(ob.p);
	free(eb.p);
	if (envp) { for (uint32_t j = 0; j < envc; j++) free(envp[j]); free(envp); }
	for (uint32_t j = 0; j < argc; j++) free(argv[j]);
	free(argv);
	if (cwd != cwd_buf) free(cwd);
}

static int rm_rf_at(int pfd, const char *name)
{
	if (unlinkat(pfd, name, 0) == 0)
		return 0;
	if (errno != EISDIR && errno != EPERM)
		return -1;
	int fd = openat(pfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);

	if (fd < 0)
		return -1;
	DIR *d = fdopendir(fd);

	if (!d) {
		int e = errno;

		close(fd);
		errno = e;
		return -1;
	}
	struct dirent *ent;

	while ((ent = readdir(d)) != NULL) {
		if (!strcmp(ent->d_name, ".") || !strcmp(ent->d_name, ".."))
			continue;
		if (ent->d_type == DT_DIR) {
			if (rm_rf_at(fd, ent->d_name) < 0 && errno != ENOENT) {
				int e = errno;

				closedir(d);
				errno = e;
				return -1;
			}
		} else {
			if (unlinkat(fd, ent->d_name, 0) < 0) {
				if ((errno == EISDIR || errno == EPERM) && rm_rf_at(fd, ent->d_name) == 0)
					continue;
				if (errno != ENOENT) {
					int e = errno;

					closedir(d);
					errno = e;
					return -1;
				}
			}
		}
	}
	closedir(d);
	return unlinkat(pfd, name, AT_REMOVEDIR);
}

static void handle_request(uint32_t op, const unsigned char *payload, size_t len)
{
	struct reader r = { payload, len, 0 };
	char p1[1024], p2[1024];

	switch (op) {
	case OP_EXIT: {
		uint32_t code = 0;

		if (r_u32(&r, &code) == 0 && r.len > r.off)
			write_all_fd(2, r.p + r.off, r.len - r.off);
		_exit((int)(code & 0xff));
	}
	case OP_FALLBACK:
		fallback_exec();
	case R_READ: {
		int32_t fd;
		uint32_t max_len;

		if (r_i32(&r, &fd) < 0 || r_u32(&r, &max_len) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		if (max_len > (16u << 20))
			max_len = 16u << 20;
		out_reset(OP_REPLY);
		out_i32(0);
		buf_reserve(&out, out.len + max_len);
		ssize_t n;

		do {
			n = read(fd, out.p + out.len, max_len);
		} while (n < 0 && errno == EINTR);
		if (n < 0) {
			reply_err(errno);
			return;
		}
		out.len += (size_t)n;
		out_send();
		return;
	}
	case R_WRITE: {
		int32_t fd;

		if (r_i32(&r, &fd) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		const unsigned char *data = r.p + r.off;
		size_t rem = r.len - r.off;
		size_t done = 0;

		while (done < rem) {
			ssize_t n = write(fd, data + done, rem - done);

			if (n > 0) {
				done += (size_t)n;
			} else if (n < 0 && errno == EINTR) {
				continue;
			} else {
				if (done == 0) {
					reply_err(errno);
					return;
				}
				break;
			}
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_u32((uint32_t)done);
		out_send();
		return;
	}
	case R_OPEN: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t flags, mode;

		if (!path || r_u32(&r, &flags) < 0 || r_u32(&r, &mode) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int fd = open(path, map_open_flags(flags), (mode_t)mode);
		int e = fd < 0 ? errno : 0;

		if (path != p1) free(path);
		if (fd < 0) {
			reply_err(e);
			return;
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_i32(fd);
		out_send();
		return;
	}
	case R_CLOSE: {
		int32_t fd;

		if (r_i32(&r, &fd) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		if (close(fd) < 0)
			reply_err(errno);
		else
			reply_err(0);
		return;
	}
	case R_PREAD: {
		int32_t fd;
		uint64_t off;
		uint32_t max_len;

		if (r_i32(&r, &fd) < 0 || r_u64(&r, &off) < 0 || r_u32(&r, &max_len) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		if (max_len > (16u << 20))
			max_len = 16u << 20;
		out_reset(OP_REPLY);
		out_i32(0);
		buf_reserve(&out, out.len + max_len);
		ssize_t n;

		do {
			n = pread(fd, out.p + out.len, max_len, (off_t)off);
		} while (n < 0 && errno == EINTR);
		if (n < 0) {
			reply_err(errno);
			return;
		}
		out.len += (size_t)n;
		out_send();
		return;
	}
	case R_PWRITE: {
		int32_t fd;
		uint64_t off;

		if (r_i32(&r, &fd) < 0 || r_u64(&r, &off) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		const unsigned char *data = r.p + r.off;
		size_t rem = r.len - r.off;
		size_t done = 0;

		while (done < rem) {
			ssize_t n = pwrite(fd, data + done, rem - done, (off_t)(off + done));

			if (n > 0)
				done += (size_t)n;
			else if (n < 0 && errno == EINTR)
				continue;
			else {
				if (done == 0) {
					reply_err(errno);
					return;
				}
				break;
			}
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_u32((uint32_t)done);
		out_send();
		return;
	}
	case R_STAT: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t follow = 1;
		struct stat st;

		if (!path || r_u32(&r, &follow) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int rc = follow ? stat(path, &st) : lstat(path, &st);
		int e = rc < 0 ? errno : 0;

		if (path != p1) free(path);
		if (rc < 0) {
			reply_err(e);
			return;
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_stat(&st);
		out_send();
		return;
	}
	case R_FSTAT: {
		int32_t fd;
		struct stat st;

		if (r_i32(&r, &fd) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		if (fstat(fd, &st) < 0) {
			reply_err(errno);
			return;
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_stat(&st);
		out_send();
		return;
	}
	case R_REALPATH: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		char res[PATH_MAX];

		if (!path) {
			reply_err(EINVAL);
			return;
		}
		char *ok = realpath(path, res);
		int e = ok ? 0 : errno;

		if (path != p1) free(path);
		if (!ok) {
			reply_err(e);
			return;
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_cstr(res);
		out_send();
		return;
	}
	case R_READLINK: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		char res[PATH_MAX];

		if (!path) {
			reply_err(EINVAL);
			return;
		}
		ssize_t n = readlink(path, res, sizeof(res));
		int e = n < 0 ? errno : 0;

		if (path != p1) free(path);
		if (n < 0) {
			reply_err(e);
			return;
		}
		out_reset(OP_REPLY);
		out_i32(0);
		out_str(res, (size_t)n);
		out_send();
		return;
	}
	case R_READDIR: {
		char *path = r_cstr(&r, p1, sizeof(p1));

		if (!path) {
			reply_err(EINVAL);
			return;
		}
		DIR *d = opendir(path);
		int e = d ? 0 : errno;

		if (path != p1) free(path);
		if (!d) {
			reply_err(e);
			return;
		}
		out_reset(OP_REPLY);
		out_i32(0);
		size_t count_pos = out.len;

		out_u32(0);
		uint32_t count = 0;
		struct dirent *ent;

		while ((ent = readdir(d))) {
			if (!strcmp(ent->d_name, ".") || !strcmp(ent->d_name, ".."))
				continue;
			out_u8(ent->d_type);
			out_cstr(ent->d_name);
			count++;
		}
		closedir(d);
		put32(out.p + count_pos, count);
		out_send();
		return;
	}
	case R_MKDIR: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t mode = 0777, recursive = 0;

		if (!path || r_u32(&r, &mode) < 0 || r_u32(&r, &recursive) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int rc = recursive ? mkdir_p(path, (mode_t)mode) : mkdir(path, (mode_t)mode);
		int e = rc < 0 ? errno : 0;

		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_UNLINK: {
		char *path = r_cstr(&r, p1, sizeof(p1));

		if (!path) { reply_err(EINVAL); return; }
		int e = unlink(path) < 0 ? errno : 0;

		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_RMDIR: {
		char *path = r_cstr(&r, p1, sizeof(p1));

		if (!path) { reply_err(EINVAL); return; }
		int e = rmdir(path) < 0 ? errno : 0;

		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_RENAME: {
		char *oldp = r_cstr(&r, p1, sizeof(p1));
		char *newp = oldp ? r_cstr(&r, p2, sizeof(p2)) : NULL;

		if (!oldp || !newp) {
			if (oldp && oldp != p1) free(oldp);
			if (newp && newp != p2) free(newp);
			reply_err(EINVAL);
			return;
		}
		int e = rename(oldp, newp) < 0 ? errno : 0;

		if (oldp != p1) free(oldp);
		if (newp != p2) free(newp);
		reply_err(e);
		return;
	}
	case R_SYMLINK: {
		char *target = r_cstr(&r, p1, sizeof(p1));
		char *linkp = target ? r_cstr(&r, p2, sizeof(p2)) : NULL;

		if (!target || !linkp) {
			if (target && target != p1) free(target);
			if (linkp && linkp != p2) free(linkp);
			reply_err(EINVAL);
			return;
		}
		int e = symlink(target, linkp) < 0 ? errno : 0;

		if (target != p1) free(target);
		if (linkp != p2) free(linkp);
		reply_err(e);
		return;
	}
	case R_CHMOD: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t mode = 0;

		if (!path || r_u32(&r, &mode) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int e = chmod(path, (mode_t)mode) < 0 ? errno : 0;

		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_FTRUNCATE: {
		int32_t fd;
		uint64_t flen;

		if (r_i32(&r, &fd) < 0 || r_u64(&r, &flen) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		reply_err(ftruncate(fd, (off_t)flen) < 0 ? errno : 0);
		return;
	}
	case R_ACCESS: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t mode = 0;

		if (!path || r_u32(&r, &mode) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int e = access(path, (int)mode) < 0 ? errno : 0;

		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_CHDIR: {
		char *path = r_cstr(&r, p1, sizeof(p1));

		if (!path) { reply_err(EINVAL); return; }
		int rc = chdir(path);
		int e = rc < 0 ? errno : 0;

		if (path != p1) free(path);
		if (rc < 0) {
			reply_err(e);
			return;
		}
		char cwd[PATH_MAX];

		if (!getcwd(cwd, sizeof(cwd)))
			strcpy(cwd, "/");
		out_reset(OP_REPLY);
		out_i32(0);
		out_cstr(cwd);
		out_send();
		return;
	}
	case R_UTIMES: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint64_t ans = 0, mns = 0;

		if (!path || r_u64(&r, &ans) < 0 || r_u64(&r, &mns) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		struct timespec ts[2] = {
			{ (time_t)(ans / 1000000000ULL), (long)(ans % 1000000000ULL) },
			{ (time_t)(mns / 1000000000ULL), (long)(mns % 1000000000ULL) },
		};
		int e = utimensat(AT_FDCWD, path, ts, 0) < 0 ? errno : 0;

		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_FCHMOD: {
		int32_t fd;
		uint32_t mode = 0;

		if (r_i32(&r, &fd) < 0 || r_u32(&r, &mode) < 0 || fd == sock) {
			reply_err(EBADF);
			return;
		}
		reply_err(fchmod(fd, (mode_t)mode) < 0 ? errno : 0);
		return;
	}
	case R_LINK: {
		char *oldp = r_cstr(&r, p1, sizeof(p1));
		char *newp = oldp ? r_cstr(&r, p2, sizeof(p2)) : NULL;

		if (!oldp || !newp) {
			if (oldp && oldp != p1) free(oldp);
			if (newp && newp != p2) free(newp);
			reply_err(EINVAL);
			return;
		}
		int e = link(oldp, newp) < 0 ? errno : 0;

		if (oldp != p1) free(oldp);
		if (newp != p2) free(newp);
		reply_err(e);
		return;
	}
	case R_RM_RF: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t force = 0;

		if (!path || r_u32(&r, &force) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int rc = rm_rf_at(AT_FDCWD, path);
		int e = rc < 0 ? errno : 0;

		if (force && e == ENOENT)
			e = 0;
		if (path != p1) free(path);
		reply_err(e);
		return;
	}
	case R_READFILE: {
		char *path = r_cstr(&r, p1, sizeof(p1));

		if (!path) { reply_err(EINVAL); return; }
		handle_readfile(path);
		if (path != p1) free(path);
		return;
	}
	case R_WRITEFILE: {
		char *path = r_cstr(&r, p1, sizeof(p1));
		uint32_t mode = 0666, append = 0;

		if (!path || r_u32(&r, &mode) < 0 || r_u32(&r, &append) < 0) {
			if (path && path != p1) free(path);
			reply_err(EINVAL);
			return;
		}
		int flags = O_WRONLY | O_CREAT | O_CLOEXEC | (append ? O_APPEND : O_TRUNC);
		int fd = open(path, flags, (mode_t)mode);
		int e = fd < 0 ? errno : 0;

		if (path != p1) free(path);
		if (fd < 0) {
			reply_err(e);
			return;
		}
		const unsigned char *data = r.p + r.off;
		size_t rem = r.len - r.off;
		size_t done = 0;

		while (done < rem) {
			ssize_t n = write(fd, data + done, rem - done);

			if (n > 0)
				done += (size_t)n;
			else if (n < 0 && errno == EINTR)
				continue;
			else {
				e = errno;
				close(fd);
				reply_err(e);
				return;
			}
		}
		close(fd);
		reply_err(0);
		return;
	}
	case R_RESOLVE_BATCH:
		handle_resolve_batch(&r);
		return;
	case R_SPAWN_SYNC:
		handle_spawn_sync(&r);
		return;
	default:
		reply_err(ENOSYS);
		return;
	}
}

int main(int argc, char **argv)
{
	orig_argc = argc;
	orig_argv = argv;

	const char *disable = getenv("KWNODE_DISABLE");

	if (disable && strcmp(disable, "0") != 0 && *disable)
		fallback_exec();

	struct sockaddr_vm a = {
		.svm_family = AF_VSOCK,
		.svm_cid = VMADDR_CID_HOST,
		.svm_port = KWNODE_PORT,
	};
	int fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);

	if (fd < 0)
		fallback_exec();
	sock = fcntl(fd, F_DUPFD_CLOEXEC, MIN_INTERNAL_FD);
	if (sock >= 0) {
		close(fd);
	} else {
		sock = fd;
	}
	if (connect(sock, (struct sockaddr *)&a, sizeof(a)) < 0)
		fallback_exec();

	/* Build and send OP_START */
	mode_t um = umask(0);

	umask(um);
	uint32_t ttys = 0;

	for (int i = 0; i < 3; i++)
		if (isatty(i))
			ttys |= 1u << i;
	struct winsize ws = { 0 };

	if (ioctl(1, TIOCGWINSZ, &ws) && ioctl(2, TIOCGWINSZ, &ws) && ioctl(0, TIOCGWINSZ, &ws))
		memset(&ws, 0, sizeof(ws));
	char cwd[PATH_MAX];

	if (!getcwd(cwd, sizeof(cwd)))
		strcpy(cwd, "/");
	char exe[PATH_MAX];
	ssize_t exelen = readlink("/proc/self/exe", exe, sizeof(exe) - 1);

	if (exelen > 0)
		exe[exelen] = '\0';
	else
		strcpy(exe, argc > 0 ? argv[0] : "/usr/bin/node");

	uint32_t envc = 0;

	for (char **e = environ; e && *e; e++)
		envc++;

	out_reset(OP_START);
	out_u32(KWNODE_VERSION);
	out_u32((uint32_t)getpid());
	out_u32((uint32_t)getppid());
	out_u32((uint32_t)getuid());
	out_u32((uint32_t)getgid());
	out_u32((uint32_t)um);
	out_u32(ttys);
	out_u16(ws.ws_row);
	out_u16(ws.ws_col);
	out_u64(clock_ns(CLOCK_REALTIME));
	out_u64(clock_ns(CLOCK_MONOTONIC));
	out_cstr(cwd);
	out_cstr(exe);
	out_u32((uint32_t)argc);
	for (int i = 0; i < argc; i++)
		out_cstr(argv[i]);
	out_u32(envc);
	for (char **e = environ; e && *e; e++)
		out_cstr(*e);
	out_send();

	/* Main RPC loop */
	unsigned char hdr[HDR];

	for (;;) {
		if (recv_exact(sock, hdr, HDR) < 0)
			_exit(126);
		uint32_t op = get32(hdr);
		uint32_t plen = get32(hdr + 4);

		if (plen > MAX_FRAME)
			die(126, "frame too large (%u bytes)", plen);
		buf_reserve(&rx, plen);
		if (plen && recv_exact(sock, rx.p, plen) < 0)
			_exit(126);
		handle_request(op, rx.p, plen);
	}
}
