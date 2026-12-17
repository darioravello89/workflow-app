#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset PHP_INI_SCAN_DIR PHPRC MYSQL_HOME MYSQL_PWD
umask 077

action=$1 id=$2 runtime=$3 schema=$4 schema_hash=$5 server_hash=$6
shift 6
[[ $id =~ ^[a-f0-9]{32}$ ]] || exit 64
[[ $(id -u) == 0 ]] || exit 78

base=/var/tmp/workflow-app-contable
lab=$base/$id
port=33732
marker=ticket25732-$id
config=$lab/connection-private.json
server=$runtime/bin/mariadbd
socket=$lab/db.sock

if [[ ! -e $base && ! -L $base ]]; then mkdir -m 0700 -- "$base"; fi
[[ $(realpath -e -- "$base") == "$base" && $(stat -c '%u:%a' -- "$base") == 0:700 ]] || exit 78
busy() {
    if [[ $action == start && ! -e $lab && ! -L $lab ]]; then
        printf '{"id":"%s","port":%s,"started":false}\n' "$id" "$port"
    fi
    exit 75
}
exec 9>"$base/lock"
flock -n 9 || busy
[[ -x $server && $(realpath -e -- "$runtime") == "$runtime" ]] || exit 78
[[ $(sha256sum -- "$server" | cut -d ' ' -f1) == "$server_hash" ]] || exit 78

listeners() {
    awk '$2 ~ /:83C4$/ && $4 == "0A" { print $2 }' /proc/net/tcp /proc/net/tcp6
}

db() {
    "$runtime/bin/mariadb" --no-defaults --protocol=SOCKET --socket="$socket" --user=root --connect-timeout=2 --batch --skip-column-names "$@"
}

check_directory() {
    [[ $(realpath -e -- "$lab") == "$lab" && $(stat -c '%u:%a' -- "$lab") == 0:700 ]] || return 1
    [[ -f $lab/owner && $(cat -- "$lab/owner") == "$id" ]]
}

own_pid() {
    local candidate argument
    for candidate in "$lab/server.pid" "$lab/launcher.pid"; do
        [[ -f $candidate ]] || continue
        pid=$(cat -- "$candidate")
        [[ $pid =~ ^[1-9][0-9]*$ && -e /proc/$pid/exe ]] || continue
        [[ $(readlink -- "/proc/$pid/exe") == "$server" ]] || continue
        while IFS= read -r -d '' argument; do
            if [[ $argument == "--defaults-file=$lab/server.cnf" ]]; then return 0; fi
        done < "/proc/$pid/cmdline"
    done
    return 1
}

confirm_server() {
    check_directory || return 1
    own_pid || return 1
    [[ $(listeners) == 0100007F:83C4 ]] || return 1
    [[ $(db --execute='SELECT @@datadir, @@port, @@lower_case_table_names, @@event_scheduler, @@log_bin') == "$lab/data/"$'\t'"$port"$'\t0\tOFF\t0' ]]
}

confirm_marker() {
    confirm_server || return 1
    [[ $(db --execute='SELECT marker FROM lab_control.ownership') == "$marker" ]]
}

if [[ $action == stop ]]; then
    if [[ -e $lab || -L $lab ]]; then
        check_directory
        if own_pid; then
            if [[ -f $lab/ready ]]; then
                confirm_marker
                "$runtime/bin/mariadb-admin" --no-defaults --protocol=SOCKET --socket="$socket" --user=root shutdown
            else
                # The exact private configuration and executable establish ownership
                # while an interrupted initialization has yet to create the SQL mark.
                kill -TERM "$pid"
            fi
            for ((attempt=0; attempt<80; attempt++)); do
                if ! own_pid; then break; fi
                sleep 0.25
            done
            if own_pid; then exit 78; fi
        fi
        [[ -z $(listeners) ]] || exit 75
        check_directory
        rm -rf -- "$lab"
    fi
    [[ -z $(listeners) ]] || exit 75
    printf '{"id":"%s","port":%s,"stopped":true,"portReleased":true}\n' "$id" "$port"
    exit
fi

source=$1 fixture=$2 commit=$3
[[ $source == /mnt/[a-z]/* && $fixture == /mnt/[a-z]/* && $commit =~ ^[a-f0-9]{40}$ ]] || exit 64
[[ -f $source/.git/HEAD && -f $fixture ]] || exit 78
[[ $(cat -- "$source/.git/HEAD") == 'ref: refs/heads/master' ]] || exit 78
if [[ -f $source/.git/refs/heads/master ]]; then
    current=$(cat -- "$source/.git/refs/heads/master")
else
    current=$(awk '$2=="refs/heads/master" { print $1 }' "$source/.git/packed-refs")
fi
[[ $current == "$commit" ]] || exit 78

case "$action" in
    start)
        [[ -z $(listeners) ]] || busy
        [[ $(sha256sum -- "$schema" | cut -d ' ' -f1) == "$schema_hash" ]] || exit 78
        mkdir -- "$lab"
        printf '%s\n' "$id" > "$lab/owner"
        printf '%s\n' "$commit" > "$lab/commit"
        cp -- "$schema" "$lab/schema.json"
        [[ $(sha256sum -- "$lab/schema.json" | cut -d ' ' -f1) == "$schema_hash" ]] || exit 78
        "$runtime/scripts/mariadb-install-db" --no-defaults --basedir="$runtime" --datadir="$lab/data" \
            --auth-root-authentication-method=socket --skip-test-db --user=root > "$lab/install.log" 2>&1 ||
            { tail -n 12 "$lab/install.log" >&2; exit 78; }
        cat > "$lab/server.cnf" <<EOF
[mysqld]
basedir=$runtime
datadir=$lab/data
socket=$socket
pid-file=$lab/server.pid
log-error=$lab/server.log
port=$port
bind-address=127.0.0.1
event-scheduler=OFF
skip-log-bin
skip-slave-start
lower-case-table-names=0
character-set-server=utf8mb4
collation-server=utf8mb4_general_ci
innodb-buffer-pool-size=64M
EOF
        nohup "$server" --defaults-file="$lab/server.cnf" --user=root > "$lab/server-output.log" 2>&1 </dev/null 9>&- &
        printf '%s\n' "$!" > "$lab/launcher.pid"
        for ((attempt=0; attempt<80; attempt++)); do
            if [[ -S $socket ]] && confirm_server 2>/dev/null; then break; fi
            sleep 0.25
        done
        confirm_server
        password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
        app_password=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
        [[ $password =~ ^[a-f0-9]{48}$ && $app_password =~ ^[a-f0-9]{48}$ ]] || exit 78
        db > "$lab/create-principals-private.log" 2>&1 <<SQL
CREATE DATABASE lab_control;
CREATE TABLE lab_control.ownership (marker VARCHAR(80) PRIMARY KEY);
INSERT INTO lab_control.ownership VALUES ('$marker');
CREATE USER 'workflow_contable_owner'@'127.0.0.1' IDENTIFIED BY '$password';
GRANT ALL PRIVILEGES ON *.* TO 'workflow_contable_owner'@'127.0.0.1' WITH GRANT OPTION;
CREATE USER 'contable_app'@'127.0.0.1' IDENTIFIED BY '$app_password';
SQL
        cat > "$config" <<EOF
{"host":"127.0.0.1","port":$port,"marker":"$marker","username":"workflow_contable_owner","password":"$password","datadir":"$lab/data","root":"$lab","schemaFile":"$lab/schema.json","appUsername":"contable_app","appPassword":"$app_password"}
EOF
        unset password app_password
        export XSOFT_CONTABLE_LAB_CONFIG=$config
        confirm_marker
        /usr/bin/php "$fixture" "$source"
        touch -- "$lab/ready"
        printf '{"id":"%s","port":%s,"pid":%s,"commit":"%s","ready":true}\n' "$id" "$port" "$pid" "$commit"
        ;;
    test)
        [[ -f $lab/ready && $(cat -- "$lab/commit") == "$commit" ]] || exit 78
        confirm_marker
        test_file=$4
        case "$test_file" in
            tests/acceso_contable_db_role_mariadb_test.php) report=db-role-report.json ;;
            tests/acceso_contable_entitlement_mariadb_test.php) report=entitlement-critical-report.json ;;
            tests/acceso_contable_linux_mariadb_test.php) report=linux-critical-report.json ;;
            tests/acceso_contable_mariadb_test.php) report=portal-critical-report.json ;;
            *) exit 64 ;;
        esac
        export XSOFT_CONTABLE_LAB_CONFIG=$config
        /usr/bin/php "$fixture" "$source"
        rm -f -- "$lab/$report"
        cd -- "$source"
        /usr/bin/php "$test_file"
        confirm_marker
        /usr/bin/php -r '
            $proof = json_decode(file_get_contents($argv[1]), true, 512, JSON_THROW_ON_ERROR);
            if (($proof["pass"] ?? null) !== true || ($proof["marker"] ?? null) !== $argv[2] ||
                empty($proof["checks"]) || in_array(false, array_column($proof["checks"], "pass"), true)) exit(78);
            echo json_encode(["id"=>$argv[3], "commit"=>$argv[4], "file"=>$argv[5], "passed"=>true,
                "checks"=>count($proof["checks"]), "evidence"=>$proof], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR), PHP_EOL;
        ' "$lab/$report" "$marker" "$id" "$commit" "$test_file"
        ;;
    *) exit 64 ;;
esac
