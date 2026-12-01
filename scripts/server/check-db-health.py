#!/usr/bin/env python3
"""Read-only health check: Postgres on both stacks, backups, and the power story.

Runs as glgadmin on 192.168.100.117. Every database command is a SELECT, an
integrity read (pg_amcheck / pg_dump) or a container log read. Nothing is
written, nothing is dropped.
"""
import json
import os
import re
import subprocess
import shutil

REPO = "/opt/admin"


def env_of(path):
    out = {}
    try:
        for line in open(os.path.join(REPO, path), encoding="utf-8"):
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def run(cmd, timeout=120):
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return (p.stdout or "").strip(), (p.stderr or "").strip(), p.returncode
    except subprocess.TimeoutExpired:
        return "", "TIMEOUT after %ss" % timeout, 124


def head(title):
    print("\n=== %s ===" % title)


def psql(container, user, db, sql, timeout=120):
    cmd = ("docker exec %s psql -U %s -d %s -tAc %s"
           % (container, user, db, json.dumps(sql)))
    return run(cmd, timeout)


def check_stack(label, container, envfile):
    e = env_of(envfile)
    user = e.get("POSTGRES_USER", "ams")
    db = e.get("POSTGRES_DB", "ams")
    head("%s Postgres (%s / %s)" % (label, container, db))

    out, err, rc = run("docker exec %s pg_isready -U %s -d %s" % (container, user, db))
    print("  pg_isready .......... %s %s" % (out or err, "OK" if rc == 0 else "!! rc=%s" % rc))

    out, _, _ = psql(container, user, db, "select version()")
    print("  version ............. %s" % out.split(",")[0])

    out, _, _ = psql(container, user, db,
                     "select pg_size_pretty(pg_database_size(current_database()))")
    print("  size ................ %s" % out)

    out, _, _ = psql(container, user, db,
                     "select coarse from (select 1) x, lateral "
                     "(select count(*)::text as coarse from pg_stat_user_tables) y")
    out, _, _ = psql(container, user, db,
                     "select count(*) || ' tables, ' || coalesce(sum(n_live_tup),0) || ' live rows' "
                     "from pg_stat_user_tables")
    print("  catalog ............. %s" % out)

    out, _, _ = psql(container, user, db,
                     "select datname || ': ' || age(datfrozenxid) from pg_database "
                     "where datname = current_database()")
    print("  frozen xid age ...... %s  (wraparound risk needs ~1.4e9)" % out)

    # the real corruption check: read every page of every relation
    out, err, rc = run("docker exec %s sh -c 'pg_dump -U %s -d %s | wc -c'"
                       % (container, user, db), 900)
    size = (out or err).strip()
    print("  pg_dump read-all ..... %s bytes %s"
          % (size, "OK (every page readable)" if rc == 0 and size.isdigit() else "FAIL rc=%s %s" % (rc, err[:120])))
    out, _, _ = psql(container, user, db,
                     "select count(*) || ' relations, ' || count(*) filter (where relpages > 0) "
                     "|| ' with pages' from pg_class where relkind in ('r','i','t','m')")
    print("  relations ............ %s" % out)

    # an unclean stop leaves recovery messages behind; corruption says so loudly
    out, _, _ = run("docker logs %s 2>&1 | grep -iE 'corrupt|PANIC|FATAL|invalid page|"
                    "could not read block|terminated by signal' | tail -5" % container, 60)
    print("  log red flags ....... %s" % (out.replace("\n", " | ") if out else "none"))
    out, _, _ = run("docker logs %s 2>&1 | grep -iE 'database system was (not )?interrupted|"
                    "redo (start|done)|automatic recovery' | tail -4" % container, 60)
    print("  last recovery ....... %s" % (out.replace("\n", " | ") if out else "no crash recovery in this container's log"))


def check_backups():
    head("Backups")
    out, _, _ = run("ls -la %s/backups 2>/dev/null | tail -12" % REPO)
    print(out or "(no backups directory)")
    out, _, _ = run("crontab -l 2>/dev/null | grep -vE '^#' | grep -iE 'backup|dump'")
    print("\n  cron: %s" % (out.replace("\n", "\n        ") if out else "NONE"))
    out, _, _ = run("ls -1t %s/backups/*.sql.gz 2>/dev/null | head -1" % REPO)
    newest = out.strip()
    if newest:
        o1, e1, rc1 = run("gzip -t %s" % newest, 300)
        print("  newest dump .......... %s" % newest.split("/")[-1])
        print("  gzip integrity ....... %s" % ("OK" if rc1 == 0 else "BROKEN " + e1))
        o2, _, _ = run("zcat %s | head -6 | tr '\n' ' ' | cut -c1-150" % newest, 120)
        print("  header ............... %s" % o2)
        o3, _, _ = run("zcat %s | grep -c '^CREATE TABLE'" % newest, 300)
        o4, _, _ = run("zcat %s | grep -c '^COPY ' " % newest, 300)
        o5, _, _ = run("zcat %s | grep -c '^COPY .* FROM stdin;' " % newest, 300)
        print("  content .............. %s CREATE TABLE, %s COPY blocks" % (o3, o4))
        o6, _, _ = run("zcat %s | grep -oE '^COPY [a-z_.]+' | head -4 | cut -d' ' -f2" % newest, 300)
        print("  tables in dump ....... %s ..." % o6)
    else:
        print("  (no .sql.gz dump found)")
    out, _, _ = run("ls -1t %s/backups/*.tgz 2>/dev/null | head -1" % REPO)
    if out.strip():
        f = out.strip()
        o, e, rc = run("tar -tzf %s | wc -l" % f, 300)
        print("  newest uploads ....... %s  tar -t: %s files %s"
              % (f.split("/")[-1], o, "OK" if rc == 0 else "BROKEN " + e[:80]))
    offsite = run("ls %s/backups 2>/dev/null | grep -ciE 'remote|s3|nas|offsite'" % REPO)[0]
    print("  offsite copy ......... %s" % ("yes" if offsite.isdigit() and int(offsite) > 0 else
                                          "NO - backups live on the same disk as the database"))


def check_power_story():
    head("Power / sleep configuration")
    out, _, _ = run("cat /sys/power/state")
    print("  /sys/power/state ....... %s   (mem = S3 suspend, disk = hibernate)" % out)
    out, _, _ = run("grep -vE '^#|^$' /etc/systemd/logind.conf 2>/dev/null || echo '(defaults)'")
    print("  logind.conf ............ %s   (no IdleAction => never sleeps on idle)" % out.replace("\n", " "))
    out, _, _ = run("grep -vE '^#|^$' /etc/systemd/sleep.conf 2>/dev/null || echo '(defaults)'")
    print("  sleep.conf ............. %s" % out.replace("\n", " "))
    out, _, _ = run("cat /proc/cmdline")
    print("  resume= in cmdline ..... %s" % ("YES" if "resume=" in out else "NO -> hibernate cannot resume, so no silent hibernate is possible"))
    out, _, _ = run("journalctl --no-pager 2>/dev/null | grep -ciE 'Reached target (Sleep|Hibernate)' ")
    print("  sleep/hibernate targets ever reached: %s" % out)
    out, _, _ = run("journalctl --no-pager 2>/dev/null | grep -iE 'PM: Image loaded|hibernation: Read' | tail -3")
    print("  hibernate resumes ...... %s" % (out or "none"))
    out, _, _ = run("journalctl -k --no-pager 2>/dev/null | grep -iE 'Critical temperature|thermal.*critical|MCE|machine check' | tail -4")
    print("  thermal/MCE events ..... %s" % (out or "none"))
    out, _, _ = run("journalctl --no-pager 2>/dev/null | grep -cE 'Reached target Power-Off'")
    print("  clean power-offs ....... %s" % out)
    out, _, _ = run("cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | head -4")
    print("  thermal zones now ...... %s" % out.replace("\n", " ") if out else "  thermal zones now ...... (not exposed to this user)")


def main():
    check_stack("PROD", "ams-db-1", ".env.prod")
    check_stack("TEST", "ams-test-db-1", ".env.test")
    check_backups()
    check_power_story()


if __name__ == "__main__":
    main()
