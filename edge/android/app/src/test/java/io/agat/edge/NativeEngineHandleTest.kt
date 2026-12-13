package io.agat.edge

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeEngineHandleTest {
    @Test
    fun cancelCanReachRunningInference() {
        val handle = NativeEngineHandle(123L)
        val started = CountDownLatch(1)
        val cancelled = CountDownLatch(1)
        val worker = Executors.newSingleThreadExecutor()
        try {
            val inference = worker.submit<String> {
                handle.complete { address ->
                    assertEquals(123L, address)
                    started.countDown()
                    assertTrue(cancelled.await(3, TimeUnit.SECONDS))
                    "cancelled"
                }
            }
            assertTrue(started.await(3, TimeUnit.SECONDS))
            handle.cancel { address ->
                assertEquals(123L, address)
                cancelled.countDown()
            }
            assertEquals("cancelled", inference.get(3, TimeUnit.SECONDS))
        } finally {
            cancelled.countDown()
            worker.shutdownNow()
        }
    }

    @Test
    fun closeWaitsForAnOutstandingCancellationAndReleasesOnlyOnce() {
        val handle = NativeEngineHandle(456L)
        val cancelling = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val closing = CountDownLatch(1)
        val destroyed = CountDownLatch(1)
        val workers = Executors.newFixedThreadPool(2)
        try {
            val cancellation = workers.submit {
                handle.cancel {
                    cancelling.countDown()
                    assertTrue(finish.await(3, TimeUnit.SECONDS))
                }
            }
            assertTrue(cancelling.await(3, TimeUnit.SECONDS))
            val close = workers.submit {
                closing.countDown()
                handle.close { address ->
                    assertEquals(456L, address)
                    destroyed.countDown()
                }
            }
            assertTrue(closing.await(3, TimeUnit.SECONDS))
            assertFalse(destroyed.await(100, TimeUnit.MILLISECONDS))
            finish.countDown()
            cancellation.get(3, TimeUnit.SECONDS)
            close.get(3, TimeUnit.SECONDS)
            assertEquals(0L, destroyed.count)
            handle.cancel { error("cancelled after close") }
            handle.close { error("destroyed twice") }
            assertThrows(IllegalStateException::class.java) { handle.complete { "closed" } }
        } finally {
            finish.countDown()
            workers.shutdownNow()
        }
    }
}
