/*
 * mod_jhp — serve JHP templates from Apache httpd 2.4.
 *
 * JHP templates are plain JavaScript inside `<?js … js?>` tags.  All execution
 * happens in a FastCGI endpoint, so this module is a small, well-behaved
 * FastCGI client:
 *
 *     browser ──► Apache + mod_jhp ──FastCGI──► engine ──► template
 *
 * The endpoint is either an external `jhp-fpm` daemon or — on Windows, where
 * `jhp8ts.dll` is available — the engine hosted inside httpd itself
 * (`JHPEmbedded On`), which is the mod_php-like setup.
 *
 * The module deliberately keeps no state between requests (no worker pools, no
 * shared memory): one connection per request, exactly like `fastcgi_pass` in
 * nginx.  That makes it easy to reason about and trivial to restart.
 *
 * Configuration (per directory, or server wide):
 *
 *     LoadModule jhp_module modules/jhp8apache2_4.so
 *     <FilesMatch "\.jhp$">
 *         SetHandler jhp
 *     </FilesMatch>
 *     JHPFpmListen 127.0.0.1:9000     # or unix:/run/jhp-fpm.sock
 *     JHPDocRoot   /var/www/jhp-app   # optional, defaults to DocumentRoot
 *     JHPBodyLimit 16M                # optional, default 16M
 *     JHPEmbedded  On                 # Windows only, default On: in-process
 */

#include "httpd.h"
#include "http_config.h"
#include "http_core.h"
#include "http_log.h"
#include "http_protocol.h"
#include "http_request.h"
#include "ap_config.h"
#include "apr.h"
#include "apr_lib.h"
#include "apr_strings.h"
#include "apr_tables.h"
#include "apr_network_io.h"
#include "apr_time.h"
#include "util_filter.h"
#include "apr_thread_mutex.h"

#include <string.h>

#ifdef _WIN32
/*
 * Implemented in jhp_engine_host.cpp (C++): starts the JHP engine on its own
 * thread inside httpd, so the module behaves like mod_php instead of proxying
 * to a separate jhp-fpm.exe daemon.
 */
extern int jhp_engine_start(const char *module_dir, unsigned short *out_port,
                            char *err, size_t err_len);
extern void jhp_engine_stop(void);
#endif

/* ------------------------------------------------------------------ FastCGI */

#define FCGI_VERSION_1 1

#define FCGI_BEGIN_REQUEST 1
#define FCGI_ABORT_REQUEST 2
#define FCGI_END_REQUEST 3
#define FCGI_PARAMS 4
#define FCGI_STDIN 5
#define FCGI_STDOUT 6
#define FCGI_STDERR 7

#define FCGI_RESPONDER 1
#define FCGI_REQUEST_COMPLETE 0

#define JHP_MAX_RECORD 65535
#define JHP_IO_TIMEOUT 60
#define JHP_READ_CHUNK 8192
/* Upper bound for buffered response headers while looking for the blank line. */
#define JHP_MAX_HEADERS (128 * 1024)

typedef struct {
    char *listen;
    char *docroot;
    apr_off_t body_limit;
    int embedded; /* run the engine inside httpd instead of proxying */
} jhp_dir_conf;

module AP_MODULE_DECLARE_DATA jhp_module;

/* Guards lazy startup of the in-process engine (Windows). */
static apr_thread_mutex_t *jhp_engine_mutex = NULL;

/* Defined further down; only needed here to recover this module's own path. */
static void jhp_register_hooks(apr_pool_t *pool);

/* --------------------------------------------------------------- utilities */

static void *jhp_create_dir_conf(apr_pool_t *pool, char *dir)
{
    jhp_dir_conf *conf = apr_pcalloc(pool, sizeof(*conf));
    (void)dir;
    conf->listen = NULL;
    conf->docroot = NULL;
    conf->body_limit = 16 * 1024 * 1024;
#ifdef _WIN32
    conf->embedded = 1; /* Windows ships jhp8ts.dll: in-process by default */
#else
    conf->embedded = 0;
#endif
    return conf;
}

static void *jhp_merge_dir_conf(apr_pool_t *pool, void *basev, void *addv)
{
    jhp_dir_conf *base = basev;
    jhp_dir_conf *add = addv;
    jhp_dir_conf *conf = apr_pcalloc(pool, sizeof(*conf));

    conf->listen = add->listen ? add->listen : base->listen;
    conf->docroot = add->docroot ? add->docroot : base->docroot;
    conf->body_limit = add->body_limit ? add->body_limit : base->body_limit;
    conf->embedded = add->embedded ? add->embedded : base->embedded;
    return conf;
}

/* Case insensitive helpers (portable across APR versions). */
static int jhp_ieq(const char *a, const char *b)
{
    while (*a && *b) {
        if (apr_tolower((unsigned char)*a) != apr_tolower((unsigned char)*b)) {
            return 0;
        }
        a++;
        b++;
    }
    return *a == *b;
}

static void jhp_upcase(char *s)
{
    while (*s) {
        *s = (char)apr_toupper((unsigned char)*s);
        s++;
    }
}

/* Small memmem replacement (not available everywhere). */
static char *jhp_memmem(const char *haystack, apr_size_t haystack_len,
                        const char *needle, apr_size_t needle_len)
{
    apr_size_t i;
    if (!needle_len || needle_len > haystack_len) {
        return NULL;
    }
    for (i = 0; i + needle_len <= haystack_len; i++) {
        if (haystack[i] == needle[0] && !memcmp(haystack + i, needle, needle_len)) {
            return (char *)(haystack + i);
        }
    }
    return NULL;
}

/* "16M" / "512K" / "1048576" -> bytes */
static apr_off_t jhp_parse_size(const char *value)
{
    apr_off_t number = 0;
    char *end = NULL;
    apr_status_t rv = apr_strtoff(&number, value, &end, 10);

    if (rv != APR_SUCCESS || !end || end == value || number <= 0) {
        return 16 * 1024 * 1024;
    }
    while (*end == ' ') {
        end++;
    }
    switch (apr_tolower((unsigned char)*end)) {
    case 'g': number *= 1024;
    /* fall through */
    case 'm': number *= 1024;
    /* fall through */
    case 'k': number *= 1024;
    /* fall through */
    default: break;
    }
    return number;
}

static const char *jhp_set_embedded(cmd_parms *cmd, void *mconfig, int flag)
{
    jhp_dir_conf *conf = mconfig;
    (void)cmd;
    conf->embedded = flag;
    return NULL;
}

static const char *jhp_set_listen(cmd_parms *cmd, void *mconfig, const char *arg)
{
    jhp_dir_conf *conf = mconfig;
    (void)cmd;
    conf->listen = apr_pstrdup(cmd->pool, arg);
    return NULL;
}

static const char *jhp_set_docroot(cmd_parms *cmd, void *mconfig, const char *arg)
{
    jhp_dir_conf *conf = mconfig;
    (void)cmd;
    conf->docroot = apr_pstrdup(cmd->pool, arg);
    return NULL;
}

static const char *jhp_set_body_limit(cmd_parms *cmd, void *mconfig, const char *arg)
{
    jhp_dir_conf *conf = mconfig;
    (void)cmd;
    conf->body_limit = jhp_parse_size(arg);
    return NULL;
}

/* ------------------------------------------------------- FastCGI transport */

static apr_status_t jhp_sock_send(apr_socket_t *sock, const void *data, apr_size_t len)
{
    const char *p = data;
    while (len > 0) {
        apr_size_t written = len;
        apr_status_t rv = apr_socket_send(sock, p, &written);
        if (rv != APR_SUCCESS) {
            return rv;
        }
        p += written;
        len -= written;
    }
    return APR_SUCCESS;
}

static apr_status_t jhp_send_record(apr_pool_t *pool, apr_socket_t *sock,
                                    unsigned char type, apr_uint16_t request_id,
                                    const char *content, apr_size_t length)
{
    apr_size_t offset = 0;

    do {
        apr_size_t chunk = length - offset;
        apr_size_t padding;
        unsigned char *frame;
        apr_status_t rv;

        if (chunk > JHP_MAX_RECORD) {
            chunk = JHP_MAX_RECORD;
        }
        padding = (8 - (chunk % 8)) % 8;
        frame = apr_pcalloc(pool, 8 + chunk + padding);

        frame[0] = FCGI_VERSION_1;
        frame[1] = type;
        frame[2] = (unsigned char)((request_id >> 8) & 0xff);
        frame[3] = (unsigned char)(request_id & 0xff);
        frame[4] = (unsigned char)((chunk >> 8) & 0xff);
        frame[5] = (unsigned char)(chunk & 0xff);
        frame[6] = (unsigned char)padding;
        frame[7] = 0;
        if (chunk) {
            memcpy(frame + 8, content + offset, chunk);
        }

        rv = jhp_sock_send(sock, frame, 8 + chunk + padding);
        if (rv != APR_SUCCESS) {
            return rv;
        }
        offset += chunk;
    } while (offset < length);

    return APR_SUCCESS;
}

/* FastCGI name/value pair with 1 or 4 byte lengths. */
static void jhp_kv_append(apr_pool_t *pool, char **buf, apr_size_t *len,
                          apr_size_t *cap, const char *name, const char *value)
{
    apr_size_t nlen = strlen(name);
    apr_size_t vlen = value ? strlen(value) : 0;
    apr_size_t need = nlen + vlen + 8;
    char *p;

    if (*len + need > *cap) {
        apr_size_t next = *cap ? *cap * 2 : 1024;
        char *grown;
        while (next < *len + need) {
            next *= 2;
        }
        grown = apr_palloc(pool, next);
        if (*buf && *len) {
            memcpy(grown, *buf, *len);
        }
        *buf = grown;
        *cap = next;
    }

    p = *buf + *len;
    if (nlen < 128) {
        *p++ = (unsigned char)nlen;
    } else {
        apr_uint32_t v = (apr_uint32_t)nlen | 0x80000000u;
        *p++ = (unsigned char)(v >> 24);
        *p++ = (unsigned char)(v >> 16);
        *p++ = (unsigned char)(v >> 8);
        *p++ = (unsigned char)v;
    }
    if (vlen < 128) {
        *p++ = (unsigned char)vlen;
    } else {
        apr_uint32_t v = (apr_uint32_t)vlen | 0x80000000u;
        *p++ = (unsigned char)(v >> 24);
        *p++ = (unsigned char)(v >> 16);
        *p++ = (unsigned char)(v >> 8);
        *p++ = (unsigned char)v;
    }
    memcpy(p, name, nlen);
    p += nlen;
    if (vlen) {
        memcpy(p, value, vlen);
        p += vlen;
    }
    *len += (apr_size_t)(p - (*buf + *len));
}

/* Connect to the configured jhp-fpm endpoint. */
static apr_status_t jhp_connect(request_rec *r, const char *listen,
                                apr_socket_t **out)
{
    apr_pool_t *pool = r->pool;
    apr_sockaddr_t *sa = NULL;
    apr_socket_t *sock = NULL;
    apr_status_t rv;

    if (listen && !strncmp(listen, "unix:", 5)) {
        rv = apr_sockaddr_info_get(&sa, listen + 5, APR_UNIX, 0, 0, pool);
    } else {
        char *host = apr_pstrdup(pool, listen ? listen : "127.0.0.1:9000");
        char *port = strrchr(host, ':');
        if (port) {
            *port++ = '\0';
        } else {
            port = "9000";
        }
        if (host[0] == '[') { /* [::1]:9000 */
            char *close = strchr(host, ']');
            if (close) {
                *close = '\0';
                host++;
            }
        }
        if (!*host) {
            host = "127.0.0.1";
        }
        rv = apr_sockaddr_info_get(&sa, host, APR_UNSPEC, (apr_port_t)atoi(port), 0, pool);
    }

    if (rv != APR_SUCCESS) {
        ap_log_rerror(APLOG_MARK, APLOG_ERR, rv, r,
                      "mod_jhp: cannot resolve jhp-fpm endpoint '%s'", listen);
        return rv;
    }

    rv = apr_socket_create(&sock, sa->family, SOCK_STREAM,
                           sa->family == APR_UNIX ? 0 : APR_PROTO_TCP, pool);
    if (rv != APR_SUCCESS) {
        return rv;
    }
    apr_socket_timeout_set(sock, apr_time_from_sec(JHP_IO_TIMEOUT));
    apr_socket_opt_set(sock, APR_TCP_NODELAY, 1);

    rv = apr_socket_connect(sock, sa);
    if (rv != APR_SUCCESS) {
        ap_log_rerror(APLOG_MARK, APLOG_ERR, rv, r,
                      "mod_jhp: cannot connect to jhp-fpm at '%s'", listen);
        apr_socket_close(sock);
        return rv;
    }

    *out = sock;
    return APR_SUCCESS;
}

/* -------------------------------------------------------------- HTTP side */

/* Accumulates the request body (bounded by JHPBodyLimit). */
static apr_status_t jhp_read_body(request_rec *r, apr_off_t limit,
                                  char **out, apr_size_t *out_len)
{
    char chunk[JHP_READ_CHUNK];
    char *body = NULL;
    apr_size_t length = 0;
    apr_size_t capacity = 0;
    long got;
    int status;

    *out = NULL;
    *out_len = 0;

    status = ap_setup_client_block(r, REQUEST_CHUNKED_ERROR);
    if (status != OK) {
        return APR_EGENERAL;
    }
    if (!ap_should_client_block(r)) {
        return APR_SUCCESS;
    }

    while ((got = ap_get_client_block(r, chunk, sizeof(chunk))) > 0) {
        if (length + (apr_size_t)got > (apr_size_t)limit) {
            return APR_ENOSPC;
        }
        if (length + (apr_size_t)got > capacity) {
            apr_size_t next = capacity ? capacity * 2 : JHP_READ_CHUNK * 2;
            char *grown;
            while (next < length + (apr_size_t)got) {
                next *= 2;
            }
            grown = apr_palloc(r->pool, next);
            if (body && length) {
                memcpy(grown, body, length);
            }
            body = grown;
            capacity = next;
        }
        memcpy(body + length, chunk, (apr_size_t)got);
        length += (apr_size_t)got;
    }
    if (got < 0) {
        return APR_EGENERAL;
    }

    *out = body;
    *out_len = length;
    return APR_SUCCESS;
}

static void jhp_add_param(apr_pool_t *pool, char **buf, apr_size_t *len,
                          apr_size_t *cap, const char *name, const char *value)
{
    if (value && *value) {
        jhp_kv_append(pool, buf, len, cap, name, value);
    } else if (value) {
        jhp_kv_append(pool, buf, len, cap, name, "");
    }
}

/* Writes the FastCGI header block (everything before the first blank line). */
static int jhp_parse_cgi_headers(request_rec *r, char *headers, apr_size_t length)
{
    char *line = headers;
    char *end = headers + length;
    int status = HTTP_OK;

    while (line < end) {
        char *eol = memchr(line, '\n', (size_t)(end - line));
        char *value;
        apr_size_t line_len;

        if (!eol) {
            eol = end;
        }
        line_len = (apr_size_t)(eol - line);
        if (line_len && line[line_len - 1] == '\r') {
            line_len--;
        }
        line[line_len] = '\0';

        if (line_len == 0) {
            break;
        }

        value = strchr(line, ':');
        if (!value) {
            line = eol + 1;
            continue;
        }
        *value++ = '\0';
        while (*value == ' ') {
            value++;
        }

        if (jhp_ieq(line, "Status")) {
            status = atoi(value);
        } else if (jhp_ieq(line, "Content-Type")) {
            r->content_type = apr_pstrdup(r->pool, value);
        } else if (jhp_ieq(line, "Set-Cookie")) {
            apr_table_add(r->err_headers_out, "Set-Cookie", value);
        } else if (jhp_ieq(line, "Location")) {
            apr_table_set(r->headers_out, "Location", value);
        } else {
            apr_table_add(r->headers_out, line, value);
        }

        line = eol + 1;
    }

    return status;
}

#ifdef _WIN32
/* Directory of jhp8apache2_4.dll, i.e. where jhp-runtime.cjs lives. */
static int jhp_module_dir(char *buffer, apr_size_t len)
{
    HMODULE module = NULL;
    char path[MAX_PATH * 4];
    DWORD length;
    char *slash;

    if (!GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            (LPCSTR)&jhp_register_hooks, &module)) {
        return 0;
    }
    length = GetModuleFileNameA(module, path, (DWORD)sizeof(path));
    if (!length) {
        return 0;
    }
    slash = strrchr(path, '\\');
    if (!slash) {
        return 0;
    }
    *slash = '\0';
    apr_cpystrn(buffer, path, len);
    return 1;
}
#endif

static int jhp_handler(request_rec *r)
{
    jhp_dir_conf *conf = ap_get_module_config(r->per_dir_config, &jhp_module);
    const char *listen = conf->listen ? conf->listen : "127.0.0.1:9000";
    const char *docroot = conf->docroot ? conf->docroot : ap_document_root(r);

#ifdef _WIN32
    /*
     * Embedded mode: the engine is a thread inside httpd, started lazily on the
     * first request so `httpd -t` does not boot V8.
     */
    if (conf->embedded) {
        static unsigned short embedded_port = 0;
        static char embedded_error[256] = "";

        if (!embedded_port && !embedded_error[0]) {
            if (jhp_engine_mutex) {
                apr_thread_mutex_lock(jhp_engine_mutex);
            }
            if (!embedded_port && !embedded_error[0]) {
                char dir[MAX_PATH * 4];
                char err[256] = "";
                unsigned short port = 0;

                if (!jhp_module_dir(dir, sizeof(dir))) {
                    apr_cpystrn(embedded_error, "cannot locate jhp8apache2_4.dll", sizeof(embedded_error));
                } else if (jhp_engine_start(dir, &port, err, sizeof(err)) == 0) {
                    embedded_port = port;
                } else {
                    apr_cpystrn(embedded_error, err, sizeof(embedded_error));
                }
            }
            if (jhp_engine_mutex) {
                apr_thread_mutex_unlock(jhp_engine_mutex);
            }
        }

        if (embedded_error[0]) {
            ap_log_rerror(APLOG_MARK, APLOG_ERR, 0, r,
                          "mod_jhp: embedded engine failed: %s", embedded_error);
            ap_set_content_type(r, "text/html; charset=UTF-8");
            ap_rprintf(r, "<h1>503 Service Unavailable</h1>"
                          "<p>JHP engine failed to start: %s</p>", embedded_error);
            return HTTP_SERVICE_UNAVAILABLE;
        }

        listen = apr_psprintf(r->pool, "127.0.0.1:%u", (unsigned)embedded_port);
    }
#endif
    apr_socket_t *sock = NULL;
    apr_pool_t *pool = r->pool;
    char *params = NULL;
    apr_size_t params_len = 0;
    apr_size_t params_cap = 0;
    char *body = NULL;
    apr_size_t body_len = 0;
    char *pending = NULL;
    apr_size_t pending_len = 0;
    apr_size_t pending_cap = JHP_READ_CHUNK + JHP_MAX_RECORD + 8;
    char *headers_buf = NULL;
    apr_size_t headers_len = 0;
    int headers_sent = 0;
    int status = HTTP_OK;
    apr_status_t rv;

    ap_log_rerror(APLOG_MARK, APLOG_TRACE2, 0, r,
                  "mod_jhp: uri=%s handler=%s filename=%s", r->uri,
                  r->handler ? r->handler : "(null)",
                  r->filename ? r->filename : "(null)");
    if (strcmp(r->handler, "jhp") && strcmp(r->handler, "application/x-jhp")) {
        return DECLINED;
    }
    if (r->method_number == M_OPTIONS) {
        return DECLINED;
    }

    if (!r->filename) {
        return HTTP_NOT_FOUND;
    }
    {
        apr_finfo_t info;
        if (apr_stat(&info, r->filename, APR_FINFO_TYPE, r->pool) != APR_SUCCESS ||
            info.filetype != APR_REG) {
        ap_log_rerror(APLOG_MARK, APLOG_INFO, 0, r,
                      "mod_jhp: primary script unknown: %s", r->filename);
        ap_set_content_type(r, "text/html; charset=UTF-8");
        ap_rputs("<!DOCTYPE html>\n<html><body><h1>404 Not Found</h1>"
                 "<p>Primary script unknown.</p></body></html>\n", r);
            return HTTP_NOT_FOUND;
        }
    }

    rv = jhp_read_body(r, conf->body_limit, &body, &body_len);
    if (rv == APR_ENOSPC) {
        return HTTP_REQUEST_ENTITY_TOO_LARGE;
    }
    if (rv != APR_SUCCESS) {
        ap_log_rerror(APLOG_MARK, APLOG_ERR, rv, r, "mod_jhp: cannot read request body");
        return HTTP_BAD_REQUEST;
    }

    /* ---- request parameters ---- */
    jhp_add_param(pool, &params, &params_len, &params_cap, "GATEWAY_INTERFACE", "CGI/1.1");
    jhp_add_param(pool, &params, &params_len, &params_cap, "SERVER_SOFTWARE", ap_get_server_banner());
    jhp_add_param(pool, &params, &params_len, &params_cap, "SERVER_PROTOCOL", r->protocol);
    jhp_add_param(pool, &params, &params_len, &params_cap, "REQUEST_METHOD", r->method);
    jhp_add_param(pool, &params, &params_len, &params_cap, "REQUEST_URI", r->unparsed_uri);
    jhp_add_param(pool, &params, &params_len, &params_cap, "QUERY_STRING", r->args ? r->args : "");
    jhp_add_param(pool, &params, &params_len, &params_cap, "SCRIPT_NAME", r->uri);
    jhp_add_param(pool, &params, &params_len, &params_cap, "SCRIPT_FILENAME", r->filename);
    jhp_add_param(pool, &params, &params_len, &params_cap, "DOCUMENT_ROOT", docroot);
    jhp_add_param(pool, &params, &params_len, &params_cap, "SERVER_NAME", ap_get_server_name(r));
    jhp_add_param(pool, &params, &params_len, &params_cap, "SERVER_PORT",
                  apr_psprintf(pool, "%u", ap_get_server_port(r)));
    jhp_add_param(pool, &params, &params_len, &params_cap, "REMOTE_ADDR", r->useragent_ip);
    jhp_add_param(pool, &params, &params_len, &params_cap, "REMOTE_PORT",
                  apr_psprintf(pool, "%u", r->connection->client_addr
                                                 ? r->connection->client_addr->port
                                                 : 0));
    jhp_add_param(pool, &params, &params_len, &params_cap, "CONTENT_TYPE",
                  apr_table_get(r->headers_in, "Content-Type"));
    jhp_add_param(pool, &params, &params_len, &params_cap, "CONTENT_LENGTH",
                  apr_psprintf(pool, "%" APR_SIZE_T_FMT, body_len));
    if (r->server->is_virtual) {
        jhp_add_param(pool, &params, &params_len, &params_cap, "HTTPS", "on");
    }

    {
        const apr_array_header_t *headers = apr_table_elts(r->headers_in);
        int i;
        for (i = 0; i < headers->nelts; i++) {
            const apr_table_entry_t *entry = &APR_ARRAY_IDX(headers, i, apr_table_entry_t);
            char *name;
            char *key;

            if (!entry->key || !entry->val) {
                continue;
            }
            if (jhp_ieq(entry->key, "Content-Type") ||
                jhp_ieq(entry->key, "Content-Length") ||
                jhp_ieq(entry->key, "Connection") ||
                jhp_ieq(entry->key, "Proxy")) {
                continue;
            }
            name = apr_pstrdup(pool, entry->key);
            jhp_upcase(name);
            key = apr_psprintf(pool, "HTTP_%s", name);
            jhp_add_param(pool, &params, &params_len, &params_cap, key,
                          apr_pstrdup(pool, entry->val));
        }
    }

    /* ---- talk to jhp-fpm ---- */
    rv = jhp_connect(r, listen, &sock);
    if (rv != APR_SUCCESS) {
        ap_log_rerror(APLOG_MARK, APLOG_ERR, rv, r,
                      "mod_jhp: jhp-fpm is not reachable at %s", listen);
        return HTTP_SERVICE_UNAVAILABLE;
    }

    {
        char begin[8] = { 0, 0, 0, 0, 0, 0, 0, 0 };
        begin[0] = (char)((FCGI_RESPONDER >> 8) & 0xff);
        begin[1] = (char)(FCGI_RESPONDER & 0xff);
        begin[2] = 0; /* keep connection = false */
        rv = jhp_send_record(pool, sock, FCGI_BEGIN_REQUEST, 1, begin, sizeof(begin));
    }

    if (rv == APR_SUCCESS && params_len) {
        rv = jhp_send_record(pool, sock, FCGI_PARAMS, 1, params, params_len);
    }
    if (rv == APR_SUCCESS) {
        rv = jhp_send_record(pool, sock, FCGI_PARAMS, 1, NULL, 0);
    }
    if (rv == APR_SUCCESS && body_len) {
        rv = jhp_send_record(pool, sock, FCGI_STDIN, 1, body, body_len);
    }
    if (rv == APR_SUCCESS) {
        rv = jhp_send_record(pool, sock, FCGI_STDIN, 1, NULL, 0);
    }
    if (rv != APR_SUCCESS) {
        ap_log_rerror(APLOG_MARK, APLOG_ERR, rv, r, "mod_jhp: cannot send request to jhp-fpm");
        apr_socket_close(sock);
        return HTTP_BAD_GATEWAY;
    }

    /* ---- read the response ---- */
    pending = apr_palloc(pool, pending_cap);
    pending_len = 0;

    for (;;) {
        apr_size_t got;
        unsigned char *frame;
        apr_size_t content_len;
        apr_size_t padding_len;
        unsigned char type;
        char *content;

        /* Never let the read run past the buffer: `got` used to be the full
         * chunk even when only part of it fit, which wrote heap bytes past
         * `pending` whenever a large record was still incomplete. */
        if (pending_len >= pending_cap) {
            break;
        }
        got = pending_cap - pending_len;

        rv = apr_socket_recv(sock, pending + pending_len, &got);
        if (rv != APR_SUCCESS || got == 0) {
            break; /* EOF or timeout: treat as end of response */
        }
        pending_len += got;

        while (pending_len >= 8) {
            frame = (unsigned char *)pending;
            type = frame[1];
            content_len = ((apr_size_t)frame[4] << 8) | frame[5];
            padding_len = frame[6];

            if (pending_len < 8 + content_len + padding_len) {
                break; /* wait for the rest of the record */
            }
            content = pending + 8;

            if (type == FCGI_STDOUT && content_len) {
                if (!headers_sent) {
                    char *blank;

                    /* Headers can span several records: jhp-fpm splits its
                     * payload into 32 KiB chunks, so a long Set-Cookie list
                     * regularly straddles one. Buffer everything until the
                     * blank line arrives instead of throwing the first half
                     * away (which lost both headers and body bytes). */
                    if (!headers_buf) {
                        headers_buf = apr_palloc(pool, JHP_MAX_HEADERS);
                        headers_len = 0;
                    }
                    if (headers_len + content_len > JHP_MAX_HEADERS) {
                        ap_log_rerror(APLOG_MARK, APLOG_ERR, 0, r,
                                      "mod_jhp: response headers exceed %d bytes",
                                      (int)JHP_MAX_HEADERS);
                        goto done;
                    }
                    memcpy(headers_buf + headers_len, content, content_len);
                    headers_len += content_len;

                    blank = jhp_memmem(headers_buf, headers_len, "\r\n\r\n", 4);
                    if (blank) {
                        apr_size_t header_len = (apr_size_t)(blank - headers_buf) + 2;
                        apr_size_t body_off = header_len + 2;
                        char *copy = apr_palloc(pool, header_len + 1);

                        memcpy(copy, headers_buf, header_len);
                        copy[header_len] = '\0';
                        status = jhp_parse_cgi_headers(r, copy, header_len);
                        r->status = status;
                        headers_sent = 1;
                        if (headers_len > body_off) {
                            ap_rwrite(headers_buf + body_off,
                                      (int)(headers_len - body_off), r);
                        }
                    }
                } else {
                    ap_rwrite(content, (int)content_len, r);
                }
                ap_rflush(r);
            } else if (type == FCGI_STDERR && content_len) {
                ap_log_rerror(APLOG_MARK, APLOG_WARNING, 0, r,
                              "mod_jhp: jhp-fpm stderr: %.*s",
                              (int)content_len, content);
            } else if (type == FCGI_END_REQUEST) {
                pending_len = 0;
                goto done;
            }

            memmove(pending, pending + 8 + content_len + padding_len,
                    pending_len - (8 + content_len + padding_len));
            pending_len -= 8 + content_len + padding_len;

            if (pending_len == 0) {
                break;
            }
        }
    }

done:
    apr_socket_close(sock);

    if (!headers_sent) {
        ap_log_rerror(APLOG_MARK, APLOG_ERR, 0, r,
                      "mod_jhp: jhp-fpm returned no headers");
        return HTTP_BAD_GATEWAY;
    }
    return OK;
}

/* ------------------------------------------------------------- registration */

static void jhp_register_hooks(apr_pool_t *pool)
{
    apr_thread_mutex_create(&jhp_engine_mutex, APR_THREAD_MUTEX_DEFAULT, pool);
    ap_hook_handler(jhp_handler, NULL, NULL, APR_HOOK_MIDDLE);
}

static const command_rec jhp_cmds[] = {
    AP_INIT_TAKE1("JHPFpmListen", jhp_set_listen, NULL, RSRC_CONF | ACCESS_CONF,
                  "FastCGI endpoint of jhp-fpm: host:port or unix:/path/to.sock"),
    AP_INIT_TAKE1("JHPDocRoot", jhp_set_docroot, NULL, RSRC_CONF | ACCESS_CONF,
                  "Document root handed to the template as DOCUMENT_ROOT"),
    AP_INIT_TAKE1("JHPBodyLimit", jhp_set_body_limit, NULL, RSRC_CONF | ACCESS_CONF,
                  "Maximum request body buffered for jhp-fpm (e.g. 16M)"),
    AP_INIT_FLAG("JHPEmbedded", jhp_set_embedded, NULL, RSRC_CONF,
                  "On: run the JHP engine inside httpd (jhp8ts.dll); Off: proxy to jhp-fpm"),
    { NULL }
};

AP_DECLARE_MODULE(jhp) = {
    STANDARD20_MODULE_STUFF,
    jhp_create_dir_conf,
    jhp_merge_dir_conf,
    NULL,
    NULL,
    jhp_cmds,
    jhp_register_hooks
};
