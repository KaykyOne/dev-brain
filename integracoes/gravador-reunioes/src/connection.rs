use std::{
    io::Write,
    process::{Command, Stdio},
};

use url::{Host, Url};

pub struct Connection {
    pub server: Url,
    pub projects: Vec<String>,
    _key: String,
}

pub fn server_address(input: &str) -> Result<Url, String> {
    let mut server = Url::parse(input.trim())
        .map_err(|_| "Informe uma URL completa, como https://devbrain.exemplo.com.".to_owned())?;
    let loopback = match server.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(addr)) => addr.is_loopback(),
        Some(Host::Ipv6(addr)) => addr.is_loopback(),
        None => false,
    };
    if server.host().is_none()
        || (server.scheme() != "https" && !(server.scheme() == "http" && loopback))
        || !server.username().is_empty()
        || server.password().is_some()
        || server.query().is_some()
        || server.fragment().is_some()
    {
        return Err("Use HTTPS para servidores remotos. HTTP é aceito em localhost e endereços de loopback.".into());
    }
    if !server.path().ends_with('/') {
        server.set_path(&format!("{}/", server.path()));
    }
    Ok(server)
}

pub fn login(input: &str, key: String) -> Result<Connection, String> {
    let server = server_address(input)?;
    if !key.starts_with("dvb_")
        || key.len() <= 4
        || key.len() > 256
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("Informe uma chave de acesso do DevBrain começando com dvb_.".into());
    }

    let endpoint = server
        .join("api/tasks/projects")
        .map_err(|err| err.to_string())?;
    let mut request = Command::new("curl")
        .args([
            "--disable",
            "--silent",
            "--show-error",
            "--connect-timeout",
            "5",
            "--max-time",
            "12",
            "--max-filesize",
            "2097152",
            "--header",
            "@-",
            "--header",
            "Accept: application/json",
            "--write-out",
            "\n%{http_code}",
            "--url",
            endpoint.as_str(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Não foi possível abrir o cliente de rede (curl).".to_owned())?;
    let header = request
        .stdin
        .take()
        .ok_or("Canal de autenticação indisponível.")?
        .write_all(format!("Authorization: Bearer {key}\n").as_bytes());
    let output = request
        .wait_with_output()
        .map_err(|_| "Falha ao ler a resposta do DevBrain.")?;
    if header.is_err() || !output.status.success() {
        return Err("Não foi possível acessar o servidor. Confira o endereço, a rede e o certificado HTTPS.".into());
    }
    let output = String::from_utf8_lossy(&output.stdout);
    let (body, status) = output
        .rsplit_once('\n')
        .ok_or("Resposta inválida do servidor.")?;
    match status {
        "200" => {}
        "401" | "403" => {
            return Err(
                "A chave foi recusada. Confira se ela pertence a este servidor e está ativa."
                    .into(),
            );
        }
        "404" => {
            return Err(
                "API do DevBrain não encontrada. Confira o domínio e o prefixo da instalação."
                    .into(),
            );
        }
        _ => return Err(format!("O DevBrain respondeu com HTTP {status}.")),
    }
    let body: serde_json::Value =
        serde_json::from_str(body).map_err(|_| "O servidor não retornou JSON do DevBrain.")?;
    let projects = body
        .get("projects")
        .and_then(serde_json::Value::as_array)
        .ok_or("A resposta do servidor não contém os projetos do DevBrain.")?
        .iter()
        .map(|project| {
            project
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
                .ok_or("A lista de projetos veio em um formato inesperado.")
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Connection {
        server,
        projects,
        _key: key,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_prefixed_https_and_local_http() {
        assert_eq!(
            server_address("https://example.com/devbrain")
                .unwrap()
                .join("api/tasks/projects")
                .unwrap()
                .as_str(),
            "https://example.com/devbrain/api/tasks/projects"
        );
        assert!(server_address("http://localhost:3000").is_ok());
        assert!(server_address("http://[::1]:3000").is_ok());
        assert!(server_address("http://127.0.0.1:3000").is_ok());
    }

    #[test]
    fn authenticates_and_reads_projects_from_a_local_server() {
        use std::{
            io::{BufRead, BufReader},
            net::TcpListener,
            thread,
            time::Duration,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut client, _) = listener.accept().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let request = BufReader::new(&mut client)
                .lines()
                .map(Result::unwrap)
                .take_while(|line| !line.is_empty())
                .collect::<Vec<_>>();
            assert_eq!(request[0], "GET /devbrain/api/tasks/projects HTTP/1.1");
            assert!(
                request
                    .iter()
                    .any(|line| line == "Authorization: Bearer dvb_test")
            );
            let body = r#"{"projects":[{"name":"DevBrain"}]}"#;
            write!(client, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let connection = login(&format!("http://{address}/devbrain"), "dvb_test".into()).unwrap();
        assert_eq!(connection.projects, ["DevBrain"]);
        server.join().unwrap();
    }

    #[test]
    fn rejects_insecure_remote_and_ambiguous_addresses() {
        for address in [
            "http://example.com",
            "http://localhost.example.com",
            "file:///tmp/db",
            "https://user@example.com",
            "https://example.com?redirect=local",
        ] {
            assert!(server_address(address).is_err(), "{address}");
        }
    }
}
