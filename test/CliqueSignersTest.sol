// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CliqueSignersTest — exercises the Clique signer precompile (0x100).
/// @notice The precompile supports two call forms:
///  - Raw:    isSigner = 20-byte address in, 1 byte out (0x01/0x00);
///            signers  = empty in, ABI-encoded address[] out.
///  - Selector: isSigner(address) (0x7df73e27) + 32-byte ABI address in,
///            1 byte out; signers() (0x46f0975a) in, ABI address[] out.
contract CliqueSignersTest {
    address constant PRECOMPILE = address(0x100);

    /// @notice Raw form: 20-byte address in, 1 byte (0x01/0x00) out.
    function isSigner(address who) public view returns (bool) {
        (bool ok, bytes memory ret) = PRECOMPILE.staticcall(abi.encodePacked(who));
        require(ok, "precompile call failed");
        require(ret.length == 1, "bad return length");
        return ret[0] == 0x01;
    }

    /// @notice Raw form: empty in, ABI-encoded address[] out.
    function signers() public view returns (address[] memory) {
        (bool ok, bytes memory ret) = PRECOMPILE.staticcall("");
        require(ok, "precompile call failed");
        return abi.decode(ret, (address[]));
    }

    /// @notice Selector form: isSigner(address) selector + ABI address in.
    function isSignerBySelector(address who) public view returns (bool) {
        bytes memory input = abi.encodeWithSignature("isSigner(address)", who);
        (bool ok, bytes memory ret) = PRECOMPILE.staticcall(input);
        require(ok, "precompile call failed");
        require(ret.length == 1, "bad return length");
        return ret[0] == 0x01;
    }

    /// @notice Selector form: signers() selector in, ABI address[] out.
    function signersBySelector() public view returns (address[] memory) {
        bytes memory input = abi.encodeWithSignature("signers()");
        (bool ok, bytes memory ret) = PRECOMPILE.staticcall(input);
        require(ok, "precompile call failed");
        return abi.decode(ret, (address[]));
    }

    /// @notice Returns block.coinbase as the EVM sees it. On a Clique chain
    /// this is the sealer (the beneficiary computed by NewEVMBlockContext),
    /// NOT the block header's Coinbase field, which in Clique carries the
    /// vote target and is usually the zero address.
    function coinbase() public view returns (address) {
        return block.coinbase;
    }

    /// @notice State-changing check: calls the precompile in a real
    /// transaction (not eth_call) and records the result on-chain.
    /// Used to prove the precompile works in block execution too.
    bool public lastIsSigner;
    uint256 public lastSignerCount;

    function checkInTx(address who) public {
        lastIsSigner = isSigner(who);
        lastSignerCount = signers().length;
    }
}

/// @notice A plain contract (no precompile use) to prove normal contracts still work.
contract Counter {
    uint256 public count;

    function inc() public {
        count += 1;
    }
}
