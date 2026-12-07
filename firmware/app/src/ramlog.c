/* The log in RAM, readable over Bluetooth as the file /log/log.txt.
 *
 * A log backend keeps the first HEAD_SIZE bytes since boot (so the boot lines, like which IMU
 * didn't answer, are never pushed out) and the most recent TAIL_SIZE bytes in a ring. A tiny
 * read-only file system serves them as one text file through the mcumgr file group, so nRF
 * Connect Device Manager (Files tab, download /log/log.txt) or `mcumgr fs download` can fetch
 * it. Nothing goes to flash: the log covers the current power-on only.
 *
 * mcumgr asks for the file's size (stat) before opening it and keeps it open across the
 * download's chunks. RAM is tight (the throw capture takes most of it), so instead of copying
 * the text, the log stops taking new lines from the stat until the file is closed (or 5 s after
 * a stat that wasn't followed by an open). Lines logged during a download are missing from the
 * file; they still go to RTT.
 */
#include <errno.h>
#include <string.h>
#include <zephyr/fs/fs.h>
#include <zephyr/fs/fs_sys.h>
#include <zephyr/init.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log_backend.h>
#include <zephyr/logging/log_backend_std.h>
#include <zephyr/logging/log_output.h>

#define HEAD_SIZE 4096
#define TAIL_SIZE 12288
#define MNT       "/log"
#define FILE_PATH MNT "/log.txt"

static const char gap[] = "\n[... older lines dropped ...]\n";

static char head[HEAD_SIZE];
static size_t head_len;
static char tail[TAIL_SIZE];
static size_t tail_pos;          /* next write index */
static bool tail_wrapped;
static struct k_spinlock lock;

static int open_count;
static int64_t frozen_at = -1;    /* uptime of the stat that froze the text, -1: not frozen */
static off_t file_pos;
/* The file as frozen: head[0, file_head), then (if the ring wrapped) the gap marker and the
 * ring from file_from onwards, else tail[0, file_tail_n). */
static size_t file_head, file_from, file_tail_n, file_len;
static bool file_wrapped;

static bool frozen(void)
{
	return open_count > 0 || (frozen_at >= 0 && k_uptime_get() - frozen_at < 5000);
}

/* ------------------------------------------------------------------ log backend */

static int out_fn(uint8_t *data, size_t len, void *ctx)
{
	ARG_UNUSED(ctx);
	k_spinlock_key_t key = k_spin_lock(&lock);

	if (frozen()) {
		k_spin_unlock(&lock, key);
		return len;
	}
	for (size_t i = 0; i < len; i++) {
		if (head_len < HEAD_SIZE) {
			head[head_len++] = data[i];
			continue;
		}
		tail[tail_pos++] = data[i];
		if (tail_pos == TAIL_SIZE) {
			tail_pos = 0;
			tail_wrapped = true;
		}
	}
	k_spin_unlock(&lock, key);
	return len;
}

static uint8_t out_buf[64];
LOG_OUTPUT_DEFINE(ram_output, out_fn, out_buf, sizeof(out_buf));

static void process(const struct log_backend *const backend, union log_msg_generic *msg)
{
	ARG_UNUSED(backend);
	/* No colour codes: this is read as plain text. */
	uint32_t flags = log_backend_std_get_flags() & ~LOG_OUTPUT_FLAG_COLORS;

	log_output_msg_process(&ram_output, &msg->log, flags);
}

static void dropped(const struct log_backend *const backend, uint32_t cnt)
{
	ARG_UNUSED(backend);
	log_backend_std_dropped(&ram_output, cnt);
}

static void panic(const struct log_backend *const backend)
{
	ARG_UNUSED(backend);
	log_backend_std_panic(&ram_output);
}

static const struct log_backend_api ram_api = {
	.process = process,
	.dropped = IS_ENABLED(CONFIG_LOG_MODE_IMMEDIATE) ? NULL : dropped,
	.panic = panic,
};
LOG_BACKEND_DEFINE(log_backend_ram, ram_api, true);

/* ------------------------------------------------------------------ the file */

static void freeze(void)
{
	k_spinlock_key_t key = k_spin_lock(&lock);

	frozen_at = k_uptime_get();
	file_head = head_len;
	file_wrapped = tail_wrapped;
	if (tail_wrapped) {
		/* The ring's oldest line is cut off at the front: start after its newline. */
		size_t skip = 0;

		while (skip < TAIL_SIZE && tail[(tail_pos + skip) % TAIL_SIZE] != '\n') {
			skip++;
		}
		file_from = MIN(skip + 1, TAIL_SIZE);
		file_tail_n = TAIL_SIZE - file_from;
		file_len = file_head + sizeof(gap) - 1 + file_tail_n;
	} else {
		file_tail_n = tail_pos;
		file_len = file_head + file_tail_n;
	}
	k_spin_unlock(&lock, key);
}

static char file_char(size_t i)
{
	if (i < file_head) {
		return head[i];
	}
	i -= file_head;
	if (!file_wrapped) {
		return tail[i];
	}
	if (i < sizeof(gap) - 1) {
		return gap[i];
	}
	i -= sizeof(gap) - 1;
	return tail[(tail_pos + file_from + i) % TAIL_SIZE];
}

static bool is_file(const char *path)
{
	return strcmp(path, FILE_PATH) == 0;
}

static int rl_stat(struct fs_mount_t *mp, const char *path, struct fs_dirent *entry)
{
	ARG_UNUSED(mp);
	if (!is_file(path)) {
		return -ENOENT;
	}
	if (open_count == 0) {
		freeze();
	}
	entry->type = FS_DIR_ENTRY_FILE;
	strcpy(entry->name, "log.txt");
	entry->size = file_len;
	return 0;
}

static int rl_open(struct fs_file_t *filp, const char *path, fs_mode_t flags)
{
	if (!is_file(path)) {
		return -ENOENT;
	}
	if (flags & (FS_O_WRITE | FS_O_CREATE | FS_O_APPEND)) {
		return -EROFS;
	}
	if (open_count == 0 && !frozen()) {
		freeze();
	}
	open_count++;
	file_pos = 0;
	filp->filep = head;
	return 0;
}

static ssize_t rl_read(struct fs_file_t *filp, void *dest, size_t nbytes)
{
	ARG_UNUSED(filp);
	size_t n = file_pos < (off_t)file_len ? MIN(nbytes, file_len - file_pos) : 0;

	for (size_t i = 0; i < n; i++) {
		((char *)dest)[i] = file_char(file_pos + i);
	}
	file_pos += n;
	return n;
}

static int rl_lseek(struct fs_file_t *filp, off_t off, int whence)
{
	ARG_UNUSED(filp);
	off_t base = whence == FS_SEEK_SET ? 0 : whence == FS_SEEK_CUR ? file_pos : (off_t)file_len;

	if (base + off < 0) {
		return -EINVAL;
	}
	file_pos = base + off;
	return 0;
}

static off_t rl_tell(struct fs_file_t *filp)
{
	ARG_UNUSED(filp);
	return file_pos;
}

static int rl_close(struct fs_file_t *filp)
{
	ARG_UNUSED(filp);
	if (open_count > 0 && --open_count == 0) {
		frozen_at = -1;
	}
	return 0;
}

static int rl_mount(struct fs_mount_t *mp)
{
	ARG_UNUSED(mp);
	return 0;
}

static const struct fs_file_system_t ramlog_fs = {
	.open = rl_open,
	.read = rl_read,
	.lseek = rl_lseek,
	.tell = rl_tell,
	.close = rl_close,
	.mount = rl_mount,
	.stat = rl_stat,
};

static struct fs_mount_t ramlog_mnt = {
	.type = FS_TYPE_EXTERNAL_BASE,
	.mnt_point = MNT,
};

static int ramlog_init(void)
{
	int err = fs_register(FS_TYPE_EXTERNAL_BASE, &ramlog_fs);

	return err ? err : fs_mount(&ramlog_mnt);
}
SYS_INIT(ramlog_init, APPLICATION, 0);
