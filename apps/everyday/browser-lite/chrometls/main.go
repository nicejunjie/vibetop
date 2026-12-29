// vt-chrometls terminates the egress's TLS on behalf of the rewrite engine and
// re-originates it with a real Chrome ClientHello.
//
// Browser Lite's upstream TLS was Node's own: no GREASE, no key_share of
// Chrome's shape, three supported groups and no X25519MLKEM768. Cloudflare
// scores that hello far enough below a browser's that chatgpt.com answered
// every Lite visit with its managed challenge ("Verify you are human"), even
// when a single request from the same host and IP passed. Node's TLS stack
// cannot build the missing pieces, so the handshake to the site moves here:
// utls' Chrome 133 hello (GREASE everywhere, a post-quantum key share,
// Chrome's extension order).
//
// It is a byte-level TLS splice, not an HTTP proxy: the engine's decrypted
// bytes (HTTP/1.1, HTTP/2 or a WebSocket upgrade) are written straight into
// the utls session, so the two hops stay transparent to everything above TLS.
// The engine stops validating the site's certificate (it cannot see it any
// more) and this process validates it with the system roots instead; the
// engine trusts this hop because it is a private unix socket.
//
// Protocol from the egress: one line "host ip port\n", then a status line
// back — "200" once the TCP connection to the pinned address is open, or the
// failure kind ("refused", "timeout", "unreachable") — then raw bytes.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"flag"
	"io"
	"log"
	"math/big"
	"net"
	"os"
	"strings"
	"syscall"
	"time"

	utls "github.com/refraction-networking/utls"
)

const dialTimeout = 10 * time.Second
const handshakeTimeout = 20 * time.Second

// selfsigned returns a throwaway certificate for the engine-side handshake.
// The engine skips verification on this hop, so its name and issuer do not
// matter; it is regenerated on every start.
func selfsigned() tls.Certificate {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		log.Fatalf("chrometls: key: %v", err)
	}
	template := x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "vibetop-browser-lite"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * 365 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		IsCA:         true,
	}
	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		log.Fatalf("chrometls: certificate: %v", err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// kindOf names a dial failure the way the egress reports it upstream, so the
// tab can say "connection refused" instead of "the site could not be reached".
func kindOf(err error) string {
	var timeout net.Error
	if errors.As(err, &timeout) && timeout.Timeout() {
		return "timeout"
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return "refused"
	}
	return "unreachable"
}

// serve splices one tunnel: read the destination, dial it, answer the egress,
// then hand the engine's TLS to the utls session opened with Chrome's hello.
func serve(client net.Conn, cert tls.Certificate, roots *x509.CertPool) {
	defer client.Close()
	line := make([]byte, 4096)
	n, err := client.Read(line)
	if err != nil {
		return
	}
	fields := strings.Fields(string(line[:n]))
	if len(fields) != 3 {
		client.Write([]byte("unreachable\n"))
		return
	}
	host, address := fields[0], fields[1]+":"+fields[2]
	upstream, err := net.DialTimeout("tcp", address, dialTimeout)
	if err != nil {
		client.Write([]byte(kindOf(err) + "\n"))
		return
	}
	client.Write([]byte("200\n"))

	var secure *utls.UConn
	server := tls.Server(client, &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
		// The engine's ClientHello carries its protocol preference (the pooled
		// HTTP/1.1 agent offers http/1.1, the shared HTTP/2 session offers
		// both). Open the upstream with exactly that ALPN list and tell the
		// engine only what the site picked, so the engine's fallback to
		// HTTP/1.1 on an h2-refusing site keeps working through the splice.
		GetConfigForClient: func(info *tls.ClientHelloInfo) (*tls.Config, error) {
			alpn := info.SupportedProtos
			if len(alpn) == 0 {
				alpn = []string{"h2", "http/1.1"}
			}
			secure = utls.UClient(upstream, &utls.Config{
				ServerName: host,
				NextProtos: alpn,
				RootCAs:    roots,
			}, utls.HelloChrome_133)
			// The Chrome preset bakes its own ALPN list (h2, http/1.1) into the
			// hello and ignores Config.NextProtos: an HTTP/1.1-agent tunnel to an
			// h2-capable site would open as h2 upstream while the engine sends
			// HTTP/1.1 text. Build the preset first, then rewrite the extension
			// to what the engine actually offered (the documented utls way).
			if err := secure.BuildHandshakeState(); err != nil {
				return nil, err
			}
			for _, ext := range secure.Extensions {
				if a, ok := ext.(*utls.ALPNExtension); ok {
					a.AlpnProtocols = alpn
				}
			}
			secure.SetDeadline(time.Now().Add(handshakeTimeout))
			if err := secure.Handshake(); err != nil {
				return nil, err
			}
			secure.SetDeadline(time.Time{})
			next := []string{secure.ConnectionState().NegotiatedProtocol}
			if next[0] == "" {
				next = nil
			}
			if os.Getenv("VT_CHROMETLS_DEBUG") == "1" {
				log.Printf("%s: offered=%v upstream=%q downstream=%v", host, info.SupportedProtos, secure.ConnectionState().NegotiatedProtocol, next)
			}
			return &tls.Config{
				Certificates: []tls.Certificate{cert},
				MinVersion:   tls.VersionTLS12,
				NextProtos:   next,
			}, nil
		},
	})
	if err := server.Handshake(); err != nil {
		upstream.Close()
		return
	}
	secure.SetDeadline(time.Time{})
	// Splice the two TLS sessions (not the raw socket): the engine's decrypted
	// bytes are what the site's TLS session must carry.
	done := make(chan struct{}, 2)
	go func() { io.Copy(secure, server); secure.Close(); done <- struct{}{} }()
	go func() { io.Copy(server, secure); server.Close(); done <- struct{}{} }()
	<-done
	<-done
}

func main() {
	socket := flag.String("socket", "", "unix socket the egress connects to")
	// Extra trust anchor for the sites' certificates; production relies on the
	// system roots and leaves this empty (tests point it at their fixture CA).
	caFile := flag.String("ca", "", "additional trusted CA (PEM)")
	flag.Parse()
	if *socket == "" {
		log.Fatal("chrometls: --socket is required")
	}
	var roots *x509.CertPool
	if *caFile != "" {
		pem, err := os.ReadFile(*caFile)
		if err != nil {
			log.Fatalf("chrometls: ca: %v", err)
		}
		roots, err = x509.SystemCertPool()
		if err != nil || roots == nil {
			roots = x509.NewCertPool()
		}
		if !roots.AppendCertsFromPEM(pem) {
			log.Fatalf("chrometls: ca: no certificate in %s", *caFile)
		}
	}
	os.Remove(*socket)
	listener, err := net.Listen("unix", *socket)
	if err != nil {
		log.Fatalf("chrometls: listen: %v", err)
	}
	os.Chmod(*socket, 0600)
	cert := selfsigned()
	for {
		client, err := listener.Accept()
		if err != nil {
			log.Fatalf("chrometls: accept: %v", err)
		}
		go serve(client, cert, roots)
	}
}
