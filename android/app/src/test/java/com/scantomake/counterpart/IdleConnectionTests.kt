package com.scantomake.counterpart

import com.scantomake.counterpart.core.Hex
import com.scantomake.counterpart.net.HttpRequest
import com.scantomake.counterpart.net.PinnedTransport
import com.scantomake.counterpart.net.TransportException
import com.scantomake.counterpart.net.TrustPolicy
import com.scantomake.counterpart.pairing.PairingRecord
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Protocol
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Test

class IdleConnectionTests {
    @Test fun firstAnswerAfterAnIdleIntervalReachesThePairedComputerOnce() = runBlocking {
        val serverKey = HeldCertificate.Builder().commonName("localhost").build()
        val tls = HandshakeCertificates.Builder().heldCertificate(serverKey).build()
        MockWebServer().use { server ->
            server.protocols = listOf(Protocol.HTTP_1_1)
            server.useHttps(tls.sslSocketFactory(), false)
            server.start()
            val host = "https://127.0.0.1:${server.port}"
            val pin = Hex.sha256(serverKey.certificate.publicKey.encoded)
            val record = PairingRecord(mapOf("baseUrl" to JsonPrimitive(host), "publicKeySha256" to JsonPrimitive(pin)))
            val trust = TrustPolicy.Record(record)
            val transport = PinnedTransport()
            suspend fun send(method: String) = transport.send(HttpRequest(method, "$host/test"), trust, 256, 5000)
            server.enqueue(MockResponse().setBody("a"))
            server.enqueue(MockResponse().setBody("b").setSocketPolicy(SocketPolicy.DISCONNECT_AT_END))
            server.enqueue(MockResponse().setBody("c"))
            assertEquals(200, send("GET").status)
            assertEquals(200, send("GET").status)
            // One transport call is one attempt. Reuse a healthy connection for
            // the initial burst, then model an HTTP/1.1 companion closing it.
            delay(6400)
            assertEquals(200, send("PATCH").status)
            assertEquals(3, server.requestCount)
            assertEquals(0, server.takeRequest().sequenceNumber)
            assertEquals(1, server.takeRequest().sequenceNumber)
            assertEquals(0, server.takeRequest().sequenceNumber)

            // A reply lost after the write is ambiguous, never an excuse to send twice.
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setBody("duplicate"))
            try {
                send("POST")
                org.junit.Assert.fail("A lost reply must not be retried")
            } catch (_: TransportException) {}
            assertEquals(4, server.requestCount)
        }
    }
}
