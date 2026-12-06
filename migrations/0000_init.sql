-- Analíticas agregadas para apt.inled.es (APT, RPM/DNF, Pacman y descargas web)
-- Sin IPs ni cookies; 100% compatible con Cloudflare D1 Free Tier.

CREATE TABLE IF NOT EXISTS apt_machines_daily (
	day TEXT NOT NULL,
	machine_hash TEXT NOT NULL,
	manager TEXT NOT NULL,
	branch TEXT NOT NULL DEFAULT 'stable',
	country TEXT NOT NULL DEFAULT '',
	updates_count INTEGER NOT NULL DEFAULT 0,
	pkg_downloads INTEGER NOT NULL DEFAULT 0,
	last_seen INTEGER NOT NULL,
	PRIMARY KEY (day, machine_hash, manager)
);

CREATE INDEX IF NOT EXISTS idx_apt_machines_day ON apt_machines_daily(day, manager);

CREATE TABLE IF NOT EXISTS apt_package_daily (
	day TEXT NOT NULL,
	package_name TEXT NOT NULL,
	version TEXT NOT NULL DEFAULT '',
	arch TEXT NOT NULL DEFAULT '',
	ext TEXT NOT NULL DEFAULT 'deb',
	source_type TEXT NOT NULL,
	branch TEXT NOT NULL DEFAULT 'stable',
	country TEXT NOT NULL DEFAULT '',
	downloads INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, package_name, version, arch, source_type, branch, country)
);

CREATE INDEX IF NOT EXISTS idx_apt_pkg_day ON apt_package_daily(day, source_type);

CREATE TABLE IF NOT EXISTS apt_setup_daily (
	day TEXT NOT NULL,
	file_name TEXT NOT NULL,
	client_type TEXT NOT NULL,
	referer_host TEXT NOT NULL DEFAULT 'direct',
	country TEXT NOT NULL DEFAULT '',
	count INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, file_name, client_type, referer_host, country)
);

CREATE INDEX IF NOT EXISTS idx_apt_setup_day ON apt_setup_daily(day);
